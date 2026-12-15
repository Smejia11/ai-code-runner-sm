// Tests que no dependen del sandbox: validación de entrada, log y proveedores.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendLog, run, verifyLog } from "../dist/index.js";
import { tempLogDir } from "./helpers.mjs";

describe("validación de entrada", () => {
  test("exige code o testFiles, pero no ambos", async () => {
    await assert.rejects(run({ provider: "nono" }), /code.*testFiles/);
    await assert.rejects(run({ provider: "nono", code: "1", testFiles: { "a.test.mjs": "" } }), /code.*testFiles/);
  });

  test("rechaza nombres de archivo de test con rutas", async () => {
    await assert.rejects(run({ provider: "nono", testFiles: { "../x.test.mjs": "" } }), /nombre de archivo/);
    await assert.rejects(run({ provider: "nono", testFiles: { "/etc/x.test.mjs": "" } }), /nombre de archivo/);
  });

  // Hallazgos del fuzzing (test/fuzz): casos mínimos que fast-check encontró.
  test("rechaza nombres que empiezan con '-' (node los leería como opción)", async () => {
    await assert.rejects(run({ provider: "nono", testFiles: { "--.test.mjs": "" } }), /nombre de archivo/);
    await assert.rejects(run({ provider: "nono", testFiles: { "-x.test.mjs": "" } }), /nombre de archivo/);
  });

  test("rechaza límites que desactivaban o rompían el límite en silencio", async () => {
    const bad = [
      { maxOutputBytes: 0 },
      { maxOutputBytes: NaN },
      { maxOutputBytes: Infinity },
      { timeoutMs: NaN },
      { timeoutMs: 2 ** 31 },
      { timeoutMs: 1.5 },
      { timeoutMs: null },
      { memoryMb: "256" },
      { memoryMb: -1 },
    ];
    for (const limits of bad) {
      await assert.rejects(run({ provider: "nono", code: "1", limits }), TypeError, JSON.stringify(limits));
    }
  });

  test("files: rechaza rutas, nombres reservados, colisiones y contenido no string", async () => {
    const tests = { "a.test.mjs": "" };
    const bad = [
      { "../x.mjs": "" },
      { "/etc/x.mjs": "" },
      { "-x.mjs": "" },
      { "x.sh": "" },
      { "__aicr_boot.cjs": "" },
      { "main.js": "" },
      { "a.test.mjs": "" },
      { "ok.mjs": 1 },
      Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`m${i}.mjs`, ""])),
    ];
    for (const files of bad) {
      await assert.rejects(run({ provider: "nono", testFiles: tests, files }), TypeError, JSON.stringify(Object.keys(files)).slice(0, 80));
    }
    await assert.rejects(run({ provider: "nono", testFiles: tests, files: null }), TypeError);
  });

  test("rechaza un proveedor desconocido", async () => {
    await assert.rejects(run({ provider: "docker", code: "1" }), /proveedor/);
  });

  test("local-unsafe exige allowUnsafe explícito", async () => {
    await assert.rejects(run({ provider: "local-unsafe", code: "1" }), /allowUnsafe/);
  });
});

describe("log append-only con cadena de hashes", () => {
  test("una cadena íntegra se valida", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { event: "a" });
    appendLog(file, { event: "b" });
    const r = verifyLog(file);
    assert.equal(r.valid, true);
    assert.equal(r.entries, 2);
  });

  test("detecta una entrada modificada", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { event: "a", status: "failed" });
    appendLog(file, { event: "b" });
    writeFileSync(file, readFileSync(file, "utf8").replace('"failed"', '"ok"'));
    assert.equal(verifyLog(file).valid, false);
  });

  test("detecta una entrada borrada", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { event: "a" });
    appendLog(file, { event: "b" });
    appendLog(file, { event: "c" });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
    assert.equal(verifyLog(file).valid, false);
  });

  // Hallazgos del fuzzing: verifyLog lanzaba en vez de reportar el log como inválido.
  test("una línea con forma inválida es valid: false, sin lanzar", () => {
    for (const raw of ["null", "[]", "42", '"x"', '{"prev":"0","hash":"0"}', "{}"]) {
      const file = join(tempLogDir(), "runs.jsonl");
      appendLog(file, { event: "a" });
      writeFileSync(file, readFileSync(file, "utf8") + raw + "\n");
      const r = verifyLog(file);
      assert.equal(r.valid, false, raw);
      assert.match(r.error, /formato inválido/);
    }
  });

  test("appendLog no encadena sobre un log corrupto", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    writeFileSync(file, "null\n");
    assert.throws(() => appendLog(file, { event: "a" }), /corrupto/);
  });

  test("truncar el final solo se detecta con el último hash guardado aparte", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { event: "a" });
    const head = appendLog(file, { event: "b" });
    assert.equal(verifyLog(file, { expectedHead: head }).head, head);
    const [first] = readFileSync(file, "utf8").trim().split("\n");
    writeFileSync(file, first + "\n");
    assert.equal(verifyLog(file).valid, true);
    assert.equal(verifyLog(file, { expectedHead: head }).valid, false);
  });
});

describe("proveedor local-unsafe (solo desarrollo)", () => {
  test("ejecuta código con advertencia y deja registro", async () => {
    const logDir = tempLogDir();
    const r = await run({ provider: "local-unsafe", allowUnsafe: true, code: "console.log('dev')", logDir });
    assert.equal(r.status, "ok", r.stderr);
    assert.equal(r.stdout.trim(), "dev");
    assert.match(r.warnings.join(" "), /NO aísla/);
    assert.equal(verifyLog(join(logDir, "runs.jsonl")).valid, true);
  });

  test("también aplica el timeout", async () => {
    const r = await run({ provider: "local-unsafe", allowUnsafe: true, code: "while(true){}", logDir: tempLogDir(), limits: { timeoutMs: 800 } });
    assert.equal(r.status, "timeout");
  });
});

describe("proveedor e2b", () => {
  test("sin API key devuelve sandbox_error, nunca ok", { skip: process.env.E2B_API_KEY ? "hay E2B_API_KEY: este test es para el caso sin credenciales" : false }, async () => {
    const r = await run({ provider: "e2b", code: "console.log(1)", logDir: tempLogDir() });
    assert.equal(r.status, "sandbox_error");
  });
});

// appendLog lee solo el final del archivo (antes leía el log completo en cada entrada).
describe("appendLog: lectura desde el final", () => {
  test("encadena bien con líneas más grandes que el bloque de lectura y en los bordes de bloque", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    // Tamaños alrededor de 64 KiB para caer justo antes, en y después del borde.
    for (const size of [10, 65_000, 65_536, 70_000, 200_000, 5]) appendLog(file, { size, data: "x".repeat(size) });
    const r = verifyLog(file);
    assert.equal(r.valid, true, r.error);
    assert.equal(r.entries, 6);
  });

  test("tolera saltos de línea extra al final", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { a: 1 });
    writeFileSync(file, readFileSync(file, "utf8") + "\n\n\n");
    appendLog(file, { a: 2 });
    assert.equal(verifyLog(file).valid, true);
    assert.equal(verifyLog(file).entries, 2);
  });

  test("su costo no depende del tamaño del log", () => {
    const file = join(tempLogDir(), "runs.jsonl");
    appendLog(file, { inicio: true });
    const valid = readFileSync(file, "utf8");
    // 48 MiB de relleno antes de la última línea válida: leerlo entero tardaría cientos de ms.
    writeFileSync(file, "x".repeat(48 * 1024 * 1024) + "\n" + valid);
    const started = performance.now();
    for (let i = 0; i < 20; i++) appendLog(file, { i });
    const perCall = (performance.now() - started) / 20;
    assert.ok(perCall < 20, `appendLog tardó ${perCall.toFixed(1)} ms por llamada con un log de 48 MiB`);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const [prev, last] = lines.slice(-2).map((l) => JSON.parse(l));
    assert.equal(last.prev, prev.hash);
  });
});
