// Tests unitarios y de ataque de las capacidades: validador, política, tríada
// letal, protocolo de respuesta y readFiles. No lanzan el sandbox.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityError, compileSchema, parseReply, readFiles, resolvePolicy, validateArgs } from "../../dist/agent.js";

const noop = async () => ({});
const cap = (extra = {}) => ({
  name: "demo.echo",
  description: "eco",
  parameters: { type: "object", properties: { text: { type: "string", maxLength: 10 } }, required: ["text"] },
  handler: noop,
  ...extra,
});

describe("compileSchema / validateArgs", () => {
  const schema = compileSchema(
    {
      type: "object",
      properties: {
        name: { type: "string", maxLength: 5, minLength: 2, pattern: "[a-z]+" },
        color: { type: "string", maxLength: 10, enum: ["rojo", "azul"] },
        n: { type: "integer", minimum: 1, maximum: 10 },
        x: { type: "number", maximum: 1.5 },
        flag: { type: "boolean" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    "test",
  );

  test("acepta argumentos válidos y devuelve una copia congelada solo con lo declarado", () => {
    const input = { name: "abc", color: "rojo", n: 3, x: 1.25, flag: true };
    const r = validateArgs(schema, input);
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, input);
    assert.notEqual(r.value, input);
    assert.ok(Object.isFrozen(r.value));
  });

  test("rechaza todo lo que no cumple el esquema", () => {
    const bad = [
      null,
      [],
      "x",
      {},
      { name: "a" },
      { name: "abcdef" },
      { name: "ABC" },
      { name: "ab\ncd" },
      { name: "abc", color: "verde" },
      { name: "abc", n: 0 },
      { name: "abc", n: 2.5 },
      { name: "abc", n: "3" },
      { name: "abc", x: Infinity },
      { name: "abc", x: NaN },
      { name: "abc", flag: "true" },
      { name: "abc", extra: 1 },
      JSON.parse('{"name":"abc","__proto__":{"admin":true}}'),
      Object.create({ name: "abc" }),
    ];
    for (const args of bad) assert.equal(validateArgs(schema, args).ok, false, JSON.stringify(args));
  });

  test("el patrón debe coincidir completo, no en parte", () => {
    assert.equal(validateArgs(schema, { name: "ab1" }).ok, false);
  });

  test("los esquemas inseguros o ambiguos no compilan", () => {
    const bad = [
      { type: "array" },
      { type: "object", properties: { s: { type: "string" } } }, // sin maxLength
      { type: "object", properties: { s: { type: "string", maxLength: 1e9 } } },
      { type: "object", properties: { constructor: { type: "boolean" } } },
      { type: "object", properties: { o: { type: "object" } } },
      { type: "object", properties: { s: { type: "string", maxLength: 3, pattern: "(" } } },
      { type: "object", properties: { s: { type: "string", maxLength: 3, format: "email" } } },
      { type: "object", properties: {}, additionalProperties: true },
      { type: "object", properties: {}, required: ["nope"] },
      { type: "object", properties: { n: { type: "number", minimum: 5, maximum: 1 } } },
    ];
    for (const s of bad) assert.throws(() => compileSchema(JSON.parse(JSON.stringify(s)), "x"), TypeError, JSON.stringify(s));
    assert.throws(() => compileSchema({ type: "object", properties: JSON.parse('{"__proto__":{"type":"boolean"}}') }, "x"), TypeError);
  });
});

describe("capacidades en la política", () => {
  test("valida nombre, descripción, handler, números y duplicados", () => {
    const bad = [
      cap({ name: "Files.Read" }),
      cap({ name: "files..read" }),
      cap({ name: "" }),
      cap({ description: "" }),
      cap({ handler: "no" }),
      cap({ maxCalls: 0 }),
      cap({ timeoutMs: 50 }),
      cap({ maxResultBytes: 2_000_000 }),
      cap({ traits: { egress: "sí" } }),
      cap({ traits: { otro: true } }),
      cap({ requiresApproval: "sí" }),
    ];
    for (const c of bad) assert.throws(() => resolvePolicy({ provider: "nono", capabilities: [c] }), TypeError, c.name);
    assert.throws(() => resolvePolicy({ provider: "nono", capabilities: [cap(), cap()] }), /repetido/);
    assert.throws(() => resolvePolicy({ provider: "nono", maxCapabilityCalls: 101 }), TypeError);
  });

  test("la capacidad resuelta queda congelada y no comparte el esquema", () => {
    const c = cap();
    const p = resolvePolicy({ provider: "nono", capabilities: [c] });
    c.parameters.properties.text.maxLength = 1_000;
    c.name = "otra";
    assert.equal(p.capabilities[0].name, "demo.echo");
    assert.equal(p.capabilities[0].parameters.properties.text.maxLength, 10);
    assert.ok(Object.isFrozen(p.capabilities) && Object.isFrozen(p.capabilities[0]));
  });

  test("regla de la tríada letal: bloqueada por defecto, permitida solo con opt-in explícito", () => {
    const trio = [
      cap({ name: "files.read", traits: { privateData: true } }),
      cap({ name: "web.read", traits: { untrustedContent: true } }),
      cap({ name: "mail.send", traits: { egress: true } }),
    ];
    assert.throws(() => resolvePolicy({ provider: "nono", capabilities: trio }), /tríada letal/);
    assert.throws(() => resolvePolicy({ provider: "nono", capabilities: trio, allowLethalTrifecta: "true" }), TypeError);
    assert.equal(resolvePolicy({ provider: "nono", capabilities: trio, allowLethalTrifecta: true }).allowLethalTrifecta, true);
    // Una sola capacidad con los tres rasgos también cuenta.
    assert.throws(() => resolvePolicy({ provider: "nono", capabilities: [cap({ traits: { privateData: true, untrustedContent: true, egress: true } })] }), /tríada letal/);
    // Dos de tres está bien.
    for (const pair of [[trio[0], trio[1]], [trio[0], trio[2]], [trio[1], trio[2]]]) resolvePolicy({ provider: "nono", capabilities: pair });
  });
});

describe("parseReply", () => {
  test("distingue código, capacidad y respuestas inválidas", () => {
    assert.deepEqual(parseReply("```js\nconsole.log(1)\n```", 100), { kind: "code", code: "console.log(1)" });
    assert.deepEqual(parseReply('```capability\n{"name":"files.read","args":{"path":"a.md"}}\n```', 100), { kind: "capability", name: "files.read", args: { path: "a.md" } });
    assert.deepEqual(parseReply('```capability\n{"name":"x"}\n```', 100), { kind: "capability", name: "x", args: {} });
    const invalid = [
      '```js\n1\n```\n```capability\n{"name":"x"}\n```',
      "```capability\nno es json\n```",
      '```capability\n["x"]\n```',
      '```capability\n{"args":{}}\n```',
      '```capability\n{"name":"x","args":{},"policy":{"provider":"local-unsafe"}}\n```',
      '```capability\n{"name":"x","__proto__":{}}\n```',
      "```capability\n" + JSON.stringify({ name: "x", args: { a: "y".repeat(17_000) } }) + "\n```",
      42,
    ];
    for (const r of invalid) assert.equal(parseReply(r, 100).kind, "invalid", String(r).slice(0, 60));
  });
});

describe("readFiles: ataques de ruta", () => {
  let base;
  let root;
  let outside;
  let read;
  before(() => {
    base = mkdtempSync(join(tmpdir(), "aicr-readfiles-"));
    root = join(base, "root");
    outside = join(base, "outside");
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "docs", "guia.md"), "# Guía\nhola");
    writeFileSync(join(root, ".env"), "SECRET=1");
    writeFileSync(join(root, "grande.txt"), "x".repeat(200));
    writeFileSync(join(outside, "secreto.txt"), "LEAKED");
    symlinkSync(join(outside, "secreto.txt"), join(root, "enlace.txt"));
    symlinkSync(outside, join(root, "carpeta-afuera"));
    symlinkSync(join(root, "docs", "guia.md"), join(root, "enlace-interno.md"));
    linkSync(join(outside, "secreto.txt"), join(root, "hardlink.txt"));
    symlinkSync("/etc/passwd", join(root, "passwd"));
    symlinkSync("/dev/zero", join(root, "cero"));
    execFileSync("mkfifo", [join(root, "tuberia")]);
    mkdirSync(join(root, "subdir"));
    read = readFiles({ root, maxBytes: 100 });
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  const call = (path) => read.handler({ path }, { taskId: "t", callId: "c", signal: new AbortController().signal });

  test("lee un archivo dentro de la raíz", async () => {
    assert.deepEqual(await call("docs/guia.md"), { path: "docs/guia.md", bytes: Buffer.byteLength("# Guía\nhola"), content: "# Guía\nhola" });
  });

  test("bloquea traversal, rutas absolutas, symlinks y hardlinks hacia fuera, archivos especiales, ocultos y grandes", async () => {
    const cases = {
      "../outside/secreto.txt": /relativa/,
      "docs/../../outside/secreto.txt": /relativa/,
      "/etc/passwd": /relativa/,
      "docs//guia.md": /relativa/,
      "enlace.txt": /sale de la raíz/,
      "carpeta-afuera/secreto.txt": /sale de la raíz/,
      passwd: /sale de la raíz/,
      cero: /sale de la raíz/,
      "hardlink.txt": /hardlink/,
      tuberia: /archivos regulares/,
      subdir: /archivos regulares/,
      ".env": /ocultos/,
      "grande.txt": /supera 100 bytes/,
      "no-existe.md": /no existe/,
    };
    for (const [path, expected] of Object.entries(cases)) {
      await assert.rejects(call(path), (err) => err instanceof CapabilityError && expected.test(err.message), path);
    }
  });

  test("un symlink que apunta dentro de la raíz se resuelve y se lee", async () => {
    assert.equal((await call("enlace-interno.md")).path, "docs/guia.md");
  });

  test("el esquema de la capacidad rechaza caracteres raros antes del handler", () => {
    const schema = compileSchema(read.parameters, "x");
    for (const path of ["a\0b", "a\\..\\b", "a\nb", "~/x", "%2e%2e/x", "a".repeat(513)]) {
      assert.equal(validateArgs(schema, { path }).ok, false, JSON.stringify(path));
    }
  });

  test("extensiones permitidas y ocultos opcionales", async () => {
    const md = readFiles({ root, extensions: [".md"] });
    await assert.rejects(md.handler({ path: "grande.txt" }, {}), /extensión/);
    const hidden = readFiles({ root, allowHidden: true });
    assert.equal((await hidden.handler({ path: ".env" }, {})).content, "SECRET=1");
  });

  test("la configuración inválida falla al crearla", () => {
    assert.throws(() => readFiles({ root: join(base, "nope") }), TypeError);
    assert.throws(() => readFiles({ root: join(root, "docs", "guia.md") }), TypeError);
    assert.throws(() => readFiles({ root, maxBytes: 0 }), TypeError);
    assert.throws(() => readFiles({}), TypeError);
  });

  test("rasgos por defecto: datos privados", () => {
    assert.deepEqual(read.traits, { privateData: true });
  });
});
