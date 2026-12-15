// Casos benignos: deben funcionar dentro del sandbox (sin falsos positivos).
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../dist/index.js";
import { nonoSkip, tempLogDir } from "./helpers.mjs";

describe("casos benignos dentro del sandbox nono", { skip: nonoSkip }, () => {
  let logDir;
  before(() => {
    logDir = tempLogDir();
  });
  const opts = () => ({ provider: "nono", logDir, limits: { timeoutMs: 15_000 } });

  test("JavaScript simple", async () => {
    const r = await run({ code: "console.log(21 * 2)", ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assert.equal(r.stdout.trim(), "42");
    assert.equal(r.exitCode, 0);
    assert.match(r.logId, /^[0-9a-f-]{36}$/);
  });

  test("tests que importan un módulo pasado en files", async () => {
    const r = await run({
      ...opts(),
      files: { "solution.mjs": "export const suma = (a, b) => a + b;" },
      testFiles: {
        "suma.test.mjs": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { suma } from './solution.mjs'; test('suma', () => assert.equal(suma(2, 3), 5));",
      },
    });
    assert.equal(r.status, "ok", r.stderr);
    assert.match(r.stdout, /ok \d+ - suma/);
  });

  test("TypeScript: tests que importan un módulo .ts de files", async () => {
    const r = await run({
      ...opts(),
      files: { "solution.ts": "export const doble = (n: number): number => n * 2;" },
      testFiles: {
        "doble.test.mjs": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { doble } from './solution.ts'; test('doble', () => assert.equal(doble(4), 8));",
      },
    });
    assert.equal(r.status, "ok", r.stderr);
    assert.match(r.stdout, /ok \d+ - doble/);
  });

  test("TypeScript simple", async () => {
    const code = "const greet = (n: string): string => `hola ${n}`; console.log(greet('mundo'));";
    const r = await run({ code, language: "ts", ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assert.equal(r.stdout.trim(), "hola mundo");
  });

  test("leer y escribir dentro del directorio de trabajo", async () => {
    const code = `
      const fs = require("node:fs");
      fs.writeFileSync("nota.txt", "ok");
      console.log(fs.readFileSync("nota.txt", "utf8"));`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assert.equal(r.stdout.trim(), "ok");
  });

  test("un error del código es 'failed', no 'ok'", async () => {
    const r = await run({ code: "throw new Error('boom')", ...opts() });
    assert.equal(r.status, "failed");
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /boom/);
  });

  test("tests generados por IA que pasan", async () => {
    const testFiles = {
      "suma.test.mjs": `
        import { test } from "node:test";
        import assert from "node:assert/strict";
        test("suma", () => assert.equal(1 + 1, 2));`,
    };
    const r = await run({ testFiles, ...opts() });
    assert.equal(r.status, "ok", r.stdout + r.stderr);
    assert.match(r.stdout, /ok \d+ - suma/);
  });

  test("tests generados por IA que fallan", async () => {
    const testFiles = {
      "resta.test.mjs": `
        import { test } from "node:test";
        import assert from "node:assert/strict";
        test("resta", () => assert.equal(2 - 1, 5));`,
    };
    const r = await run({ testFiles, ...opts() });
    assert.equal(r.status, "failed");
    // Debe fallar por la aserción, no porque el runner no encontró el archivo.
    assert.match(r.stdout, /not ok \d+ - resta/);
  });
});
