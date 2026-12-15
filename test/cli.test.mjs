// CLI: códigos de salida y uso básico (con local-unsafe, que no requiere nono).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempLogDir } from "./helpers.mjs";

const cli = (args) => spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });

describe("CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "aicr-cli-"));
  const logDir = tempLogDir();
  const unsafe = ["--provider", "local-unsafe", "--allow-unsafe", "--log-dir", logDir];

  test("sin argumentos muestra la ayuda y sale con 64", () => {
    const r = cli([]);
    assert.equal(r.status, 64);
    assert.match(r.stdout, /Uso:/);
  });

  test("un límite inválido sale con 64 sin ejecutar nada", () => {
    const f = join(dir, "noop.js");
    writeFileSync(f, "console.log('no debería correr')");
    for (const flag of [["--memory", "abc"], ["--max-output", "0"], ["--timeout", "99999999999999999999s"]]) {
      const r = cli(["run", f, ...flag, ...unsafe]);
      assert.equal(r.status, 64, `${flag.join(" ")}: ${r.stderr}`);
      assert.doesNotMatch(r.stdout, /no debería correr/);
    }
  });

  test("run devuelve 0 cuando el código termina bien", () => {
    const f = join(dir, "ok.js");
    writeFileSync(f, "console.log('hola')");
    const r = cli(["run", f, ...unsafe]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hola/);
  });

  test("run devuelve 2 en timeout", () => {
    const f = join(dir, "loop.js");
    writeFileSync(f, "while(true){}");
    const r = cli(["run", f, "--timeout", "700ms", ...unsafe]);
    assert.equal(r.status, 2);
  });

  test("--json imprime el resultado estructurado", () => {
    const f = join(dir, "fail.js");
    writeFileSync(f, "process.exit(3)");
    const r = cli(["run", f, "--json", ...unsafe]);
    assert.equal(r.status, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, "failed");
    assert.equal(out.exitCode, 3);
  });

  test("local-unsafe sin --allow-unsafe falla con 64", () => {
    const f = join(dir, "ok2.js");
    writeFileSync(f, "1");
    const r = cli(["run", f, "--provider", "local-unsafe", "--log-dir", logDir]);
    assert.equal(r.status, 64);
    assert.match(r.stderr, /allowUnsafe/);
  });
});
