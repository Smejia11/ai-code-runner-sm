// Fuzzing con fast-check del módulo de agentes: extracción de código,
// saneado de la salida, delimitado del contenido no confiable y política.
// Mismas variables que fuzz.test.mjs: FUZZ_RUNS_FACTOR y FUZZ_SEED.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { extractCode, fenceUntrusted, POLICY_BOUNDS, resolvePolicy, sanitizeOutput } from "../../dist/agent.js";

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
