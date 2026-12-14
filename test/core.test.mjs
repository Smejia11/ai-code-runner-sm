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
