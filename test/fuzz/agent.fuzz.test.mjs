// Fuzzing con fast-check del módulo de agentes: extracción de código,
// saneado de la salida, delimitado del contenido no confiable y política.
// Mismas variables que fuzz.test.mjs: FUZZ_RUNS_FACTOR y FUZZ_SEED.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { createHttpGet, defaultBlockList, isBlockedAddress } from "../../dist/agent/capabilities/http-get.js";
import { BlockList } from "node:net";
import { posix } from "node:path";
import { compileSchema, extractCode, fenceUntrusted, hasLethalTrifecta, parseReply, POLICY_BOUNDS, resolvePolicy, sanitizeOutput, validateArgs } from "../../dist/agent.js";

const factor = Number(process.env.FUZZ_RUNS_FACTOR ?? "1");
const seed = process.env.FUZZ_SEED === undefined ? undefined : Number(process.env.FUZZ_SEED);
const params = (numRuns) => ({ numRuns: Math.ceil(numRuns * factor), ...(seed === undefined ? {} : { seed }) });

// Caracteres que un programa hostil usaría para engañar a quien lee su salida.
const tricky = fc.constantFrom(
  ...[0, 7, 8, 11, 12, 13, 27, 127, 0x85, 0x9b, 0x200b, 0x200e, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff].map((c) => String.fromCharCode(c)),
  "\n", "\t", "```", "```js", ">>>UNTRUSTED STDOUT ", "<<<UNTRUSTED ", "[31m", "]0;", "ñ", "😀",
);
const hostileText = fc.array(fc.oneof(fc.string({ unit: "grapheme", maxLength: 8 }), tricky), { maxLength: 40 }).map((p) => p.join(""));

// eslint-disable-next-line no-control-regex -- justamente buscamos controles
const FORBIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;

describe("fuzz: sanitizeOutput y fenceUntrusted", () => {
  test("la salida saneada no tiene controles invisibles y respeta el tamaño", () => {
    fc.assert(
      fc.property(hostileText, fc.integer({ min: 1, max: 200 }), (text, max) => {
        const { text: out, truncated } = sanitizeOutput(text, max);
        assert.ok(!FORBIDDEN.test(out), JSON.stringify(out));
        const body = truncated ? out.slice(0, out.lastIndexOf("\n[")) : out;
        assert.ok(Buffer.byteLength(body, "utf8") <= max);
        assert.ok(!body.includes("\uFFFD") || text.includes("\uFFFD"), "partió un carácter");
      }),
      params(3000),
    );
  });

  test("el contenido nunca cierra el bloque antes de tiempo", () => {
    fc.assert(
      fc.property(hostileText, (content) => {
        const fenced = fenceUntrusted("STDOUT", content);
        const nonce = fenced.slice(0, fenced.indexOf("\n")).split(" ").at(-1);
        const close = `>>>UNTRUSTED STDOUT ${nonce}`;
        assert.equal(fenced.indexOf(close), fenced.length - close.length);
        assert.equal(fenced.slice(fenced.indexOf("\n") + 1, -(close.length + 1)), content);
      }),
      params(2000),
    );
  });
});

describe("fuzz: extractCode", () => {
  test("devuelve como mucho un bloque, sin NUL, dentro del tamaño y presente en la respuesta", () => {
    fc.assert(
      fc.property(hostileText, fc.integer({ min: 1, max: 500 }), (reply, max) => {
        const r = extractCode(reply, max);
        if (!r.ok) {
          assert.equal(typeof r.reason, "string");
          return;
        }
        assert.ok(!r.code.includes("\0"));
        assert.ok(Buffer.byteLength(r.code, "utf8") <= max);
        assert.ok(reply.replace(/\r\n?/g, "\n").includes(r.code));
        assert.equal((reply.match(/^\s*```\s*$/gm) ?? []).length >= 1, true);
      }),
      params(3000),
    );
  });

  test("dos bloques nunca se aceptan", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), (a, b, between) => {
        fc.pre(![a, b, between].some((s) => s.includes("```")));
        const reply = "```js\n" + (a || "x") + "\n```\n" + between + "\n```js\n" + (b || "y") + "\n```";
        assert.equal(extractCode(reply, 10_000).ok, false);
      }),
      params(1000),
    );
  });
});

describe("fuzz: resolvePolicy", () => {
  const anyValue = fc.oneof(fc.integer(), fc.double(), fc.string({ maxLength: 5 }), fc.constantFrom(null, undefined, NaN, Infinity, -1, 0, true, [], {}));
  const anyPolicy = fc.record(
    {
      provider: fc.constantFrom("nono", "e2b", "local-unsafe", "docker", "", undefined),
      language: fc.constantFrom("js", "ts", "py", undefined),
      maxIterations: anyValue,
      maxTotalMs: anyValue,
      maxCodeBytes: anyValue,
      maxFeedbackBytes: anyValue,
      agentTimeoutMs: anyValue,
      env: fc.option(fc.dictionary(fc.string({ maxLength: 12 }), fc.oneof(fc.string({ maxLength: 6 }), anyValue), { maxKeys: 3 }), { nil: undefined }),
    },
    { requiredKeys: [] },
  );

  test("o lanza TypeError, o devuelve una política congelada dentro de los techos y sin local-unsafe", () => {
    fc.assert(
      fc.property(anyPolicy, (input) => {
        let p;
        try {
          p = resolvePolicy(input);
        } catch (err) {
          assert.ok(err instanceof TypeError, String(err));
          return;
        }
        assert.ok(p.provider === "nono" || p.provider === "e2b");
        assert.ok(Object.isFrozen(p) && Object.isFrozen(p.env) && Object.isFrozen(p.limits));
        for (const [key, [min, max]] of Object.entries(POLICY_BOUNDS)) {
          assert.ok(Number.isSafeInteger(p[key]) && p[key] >= min && p[key] <= max, `${key}=${p[key]}`);
        }
        for (const [name, value] of Object.entries(p.env)) {
          assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
          assert.doesNotMatch(name, /^(PATH|HOME|NODE_|LD_|DYLD_)/i);
          assert.equal(typeof value, "string");
        }
      }),
      params(3000),
    );
  });
});

// ---------------------------------------------------------------------------
// Capacidades (ADR 0002)
// ---------------------------------------------------------------------------


describe("fuzz: validateArgs", () => {
  const field = fc.oneof(
    fc.record({ type: fc.constant("string"), maxLength: fc.integer({ min: 0, max: 12 }), enum: fc.option(fc.uniqueArray(fc.string({ maxLength: 4 }), { minLength: 1, maxLength: 3 }), { nil: undefined }), pattern: fc.option(fc.constantFrom("[a-z]*", "\\d+", "a|b", ".*"), { nil: undefined }) }, { requiredKeys: ["type", "maxLength"] }),
    fc.record({ type: fc.constantFrom("integer", "number"), minimum: fc.option(fc.integer({ min: -50, max: 0 }), { nil: undefined }), maximum: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }) }, { requiredKeys: ["type"] }),
    fc.record({ type: fc.constant("boolean") }),
  );
  const schemaArb = fc
    .dictionary(fc.stringMatching(/^[a-z]{1,6}$/), field, { minKeys: 1, maxKeys: 4 })
    .chain((properties) => fc.subarray(Object.keys(properties)).map((required) => ({ type: "object", properties, required })));
  const anyValue = fc.oneof(fc.string({ maxLength: 15 }), fc.integer({ min: -100, max: 100 }), fc.double(), fc.boolean(), fc.constantFrom(null, undefined, NaN, Infinity, [], {}, 2 ** 60));

  // Comprobación independiente de lo que el validador promete.
  const satisfies = (f, v) => {
    if (f.type === "boolean") return typeof v === "boolean";
    if (f.type === "string") {
      if (typeof v !== "string" || [...v].length > f.maxLength) return false;
      if (f.enum && !f.enum.includes(v)) return false;
      if (f.pattern && !new RegExp(`^(?:${f.pattern})$`, "u").test(v)) return false;
      return true;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
    if (f.type === "integer" && !Number.isSafeInteger(v)) return false;
    return (f.minimum === undefined || v >= f.minimum) && (f.maximum === undefined || v <= f.maximum);
  };

  test("si acepta, cada valor cumple su campo, están los obligatorios y no hay extras; nunca lanza", () => {
    fc.assert(
      fc.property(schemaArb, fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), anyValue, { maxKeys: 5 }), (schema, args) => {
        const compiled = compileSchema(schema, "fuzz");
        const r = validateArgs(compiled, args);
        if (!r.ok) return;
        assert.deepEqual(Object.keys(r.value).sort(), Object.keys(args).sort());
        for (const req of schema.required) assert.ok(Object.hasOwn(r.value, req));
        for (const [k, v] of Object.entries(r.value)) assert.ok(satisfies(schema.properties[k], v), `${k}=${String(v)}`);
      }),
      params(3000),
    );
  });
});

describe("fuzz: parseReply", () => {
  test("nunca lanza; una petición de capacidad viene de un único bloque ```capability", () => {
    const pieces = fc.oneof(hostileText, fc.constantFrom("```capability", '{"name":"files.read","args":{"path":"a"}}', "{", "}", '"name"', "```js", "```"));
    fc.assert(
      fc.property(fc.array(pieces, { maxLength: 12 }).map((p) => p.join("\n")), (reply) => {
        const r = parseReply(reply, 1000);
        assert.ok(["code", "capability", "invalid"].includes(r.kind));
        if (r.kind === "capability") {
          assert.equal((reply.match(/^\s*```capability\s*$/gm) ?? []).length, 1);
          assert.equal(typeof r.name, "string");
          assert.ok(r.name.length > 0 && r.name.length <= 64);
        }
        if (r.kind === "code") assert.ok(Buffer.byteLength(r.code, "utf8") <= 1000);
      }),
      params(3000),
    );
  });
});

describe("fuzz: regla de la tríada letal", () => {
  test("una política se acepta si y solo si no junta los tres rasgos o hay opt-in explícito", () => {
    const traits = fc.record({ privateData: fc.boolean(), untrustedContent: fc.boolean(), egress: fc.boolean() }, { requiredKeys: [] });
    fc.assert(
      fc.property(fc.array(traits, { maxLength: 5 }), fc.option(fc.boolean(), { nil: undefined }), (list, allow) => {
        const capabilities = list.map((t, i) => ({
          name: `c${i}.x`,
          description: "d",
          parameters: { type: "object", properties: {} },
          handler: async () => null,
          traits: t,
        }));
        const trio = hasLethalTrifecta(capabilities.map((c) => ({ traits: c.traits })));
        let accepted = true;
        try {
          resolvePolicy({ provider: "nono", capabilities, allowLethalTrifecta: allow });
        } catch {
          accepted = false;
        }
        assert.equal(accepted, !trio || allow === true);
      }),
      params(1000),
    );
  });
});

// ---------------------------------------------------------------------------
// httpGet: una IPv4 recibe el mismo veredicto en todas sus formas IPv6
// ---------------------------------------------------------------------------


describe("fuzz: isBlockedAddress", () => {
  const bl = defaultBlockList();
  test("::ffff:, 64:ff9b:: y 2002:: con una IPv4 privada se bloquean igual que la IPv4", () => {
    fc.assert(
      fc.property(fc.ipV4(), (ip) => {
        const [a, b, c, d] = ip.split(".").map(Number);
        const h1 = ((a << 8) | b).toString(16);
        const h2 = ((c << 8) | d).toString(16);
        const expected = isBlockedAddress(ip, bl);
        for (const form of [`::ffff:${ip}`, `::ffff:${h1}:${h2}`, `64:ff9b::${ip}`, `64:ff9b::${h1}:${h2}`]) {
          assert.equal(isBlockedAddress(form, bl), expected, `${form} vs ${ip}`);
        }
        // 6to4 lleva la IPv4 en los bits 16–47: si la IPv4 está bloqueada, la 2002:: también.
        if (expected) assert.equal(isBlockedAddress(`2002:${h1}:${h2}::1`, bl), true, `2002 con ${ip}`);
      }),
      params(3000),
    );
  });

  test("nunca lanza, con cualquier texto", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.ipV6(), fc.ipV4Extended()), (s) => { assert.equal(typeof isBlockedAddress(s, bl), "boolean"); }), params(2000));
  });
});

// ---------------------------------------------------------------------------
// httpGet: con paths, ninguna URL aceptada sale del prefijo tal como la leería
// un servidor (decodificando hasta dos veces, "\" como "/" y "..;" como "..").
// ---------------------------------------------------------------------------


describe("fuzz: httpGet paths", () => {
  const reached = [];
  const def = createHttpGet(
    { allow: ["docs.test"], paths: ["/api/"] },
    { lookup: async () => { reached.push(true); throw new Error("STOP"); }, blockList: new BlockList() },
  );
  const accepted = async (url) => {
    reached.length = 0;
    try {
      await def.handler({ url }, { signal: new AbortController().signal });
    } catch {
      // "no se pudo resolver" significa que checkUrl la aceptó y llegó al DNS.
    }
    return reached.length > 0;
  };
  const serverView = (pathname) => {
    let p = pathname;
    for (let i = 0; i < 2; i++) {
      try {
        p = decodeURIComponent(p);
      } catch {
        break;
      }
    }
    p = p.split(String.fromCharCode(92)).join("/").split("/").map((seg) => seg.replace(/;.*$/, "")).join("/");
    return posix.normalize(p);
  };
  const piece = fc.constantFrom("..", ".", "%2e", "%2E", "%2f", "%2F", "%5c", "%25", "%252e", "%252f", ";", ";x", "\\", "/", "api", "secret", "a", "%20", "%C3%B1", "-admin");

  test("toda ruta aceptada, vista por el servidor, queda bajo /api/", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(piece, { maxLength: 8 }), async (parts) => {
        const url = "https://docs.test/api/" + parts.join("");
        if (!(await accepted(url))) return;
        const view = serverView(new URL(url).pathname);
        assert.ok(view.startsWith("/api/") || view === "/api", `${url} → ${view}`);
      }),
      params(2000),
    );
  });
});
