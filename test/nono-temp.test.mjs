// Archivos temporales de nono: se borran siempre, el código no llega a ellos y un disco
// lleno no acaba con nono borrando /dev/null.
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, run } from "../dist/index.js";
import { nonoSkip, tempLogDir } from "./helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prev = process.env.TMPDIR;
let dir;
const useTmp = (parent) => {
  mkdirSync(parent, { recursive: true });
  dir = mkdtempSync(join(parent, "aicr-nt-"));
  process.env.TMPDIR = dir;
};
beforeEach(() => useTmp(tmpdir()));
afterEach(() => {
  if (prev === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prev;
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(homedir(), ".aicr-nonotemp"), { recursive: true, force: true });
});
const strayInTmp = () => readdirSync("/tmp").filter((n) => /^(nono-|\.nono-)/.test(n)).sort();
const logDir = tempLogDir();

describe("archivos temporales de nono", { skip: nonoSkip }, () => {
  test("ningún final de ejecución deja archivos: normal, timeout, límites y pool", async () => {
    const before = strayInTmp();
    const expected = [
      ["ok", { code: "1" }],
      ["timeout", { code: "while (true) {}", limits: { timeoutMs: 600 } }],
      ["resource_limit", { code: "for (;;) console.log('x'.repeat(9999))" }],
      ["timeout", { code: "1", limits: { timeoutMs: 100 } }], // muere mientras nono arranca
    ];
    for (const [status, opts] of expected) {
      const r = await run({ provider: "nono", logDir, ...opts });
      assert.equal(r.status, status, r.stderr);
      assert.deepEqual(readdirSync(dir), [], `quedan archivos tras ${status}`);
    }
    for (const wait of [0, 40, 80, 120, 400]) {
      const pool = createPool({ provider: "nono", size: 3 });
      await sleep(wait);
      await pool.close();
      assert.deepEqual(readdirSync(dir), [], `quedan archivos al cerrar el pool a los ${wait} ms`);
    }
    assert.deepEqual(strayInTmp(), before, "nada nuevo de nono en /tmp");
  });

  for (const base of ["/tmp", "home"]) {
    for (const nodePermission of [true, false]) {
      test(`el código no puede leer ni modificar los archivos de nono (TMPDIR en ${base}, ${nodePermission ? "capas por defecto" : "solo nono"})`, async () => {
        rmSync(dir, { recursive: true });
        useTmp(base === "home" ? join(homedir(), ".aicr-nonotemp") : base);
        const code = `
          const fs = require('node:fs'); const path = require('node:path');
          const T = path.dirname(process.env.HOME); let attempts = 0;
          // Con una ruta larga nono no crea su lanzador (límite de los sockets Unix): se intenta plantar uno.
          const launcher = process.env.BROWSER ?? path.join(T, 'nono-browser');
          const t = (what, fn) => { attempts++; try { fn(); console.log('LEAKED: ' + what); } catch (e) { console.log('blocked ' + what + ' ' + e.code); } };
          t('list', () => fs.readdirSync(T));
          t('plant', () => fs.writeFileSync(path.join(T, 'x'), '1'));
          t('plant-home', () => fs.writeFileSync(path.join(process.env.HOME, 'x'), '1'));
          t('launcher', () => fs.appendFileSync(launcher, 'x'));
          t('launcher-dir', () => fs.writeFileSync(path.join(path.dirname(launcher), 'x'), '1'));
          t('state', () => fs.appendFileSync(process.env.NONO_CAP_FILE, 'x'));
          t('state-rm', () => fs.rmSync(process.env.NONO_CAP_FILE));
          console.log('ATTEMPTS ' + attempts, launcher.startsWith(T), process.env.NONO_CAP_FILE.startsWith(T));`;
        for (const exec of ["run", "pool"]) {
          const opts = { code, logDir };
          let r;
          if (exec === "run") r = await run({ provider: "nono", layers: { nodePermission }, ...opts });
          else {
            const pool = createPool({ provider: "nono", size: 1, layers: { nodePermission } });
            while (pool.stats().idle < 1) await sleep(10);
            r = await pool.run(opts);
            await pool.close();
          }
          assert.match(r.stdout, /ATTEMPTS 7 true true/, `el ataque no corrió: ${r.stdout}${r.stderr}`);
          assert.ok(!r.stdout.includes("LEAKED:"), r.stdout);
          for (const m of r.stdout.matchAll(/^blocked \S+ (\S+)$/gm)) assert.match(m[1], /^(EACCES|EPERM|ENOENT|EROFS|ERR_ACCESS_DENIED)$/, r.stdout);
        }
      });
    }
  }

  test("el código no ve el TMPDIR interno, y sí el HOME y TMPDIR que pida el usuario", async () => {
    const code = "console.log(JSON.stringify([process.env.TMPDIR ?? null, process.env.HOME, Object.keys(process.env).filter((k) => k.startsWith('AICR'))]))";
    const a = JSON.parse((await run({ provider: "nono", code, logDir })).stdout);
    assert.equal(a[0], null);
    assert.deepEqual(a[2], []);
    const env = { TMPDIR: "/tmp/mio", HOME: "/nope" };
    assert.deepEqual(JSON.parse((await run({ provider: "nono", code, env, logDir })).stdout), ["/tmp/mio", "/nope", []]);
    assert.deepEqual(readdirSync(dir), [], "un TMPDIR del usuario no reactiva la fuga");
  });
});

// nono 0.83/0.84: si no puede escribir su archivo de estado, usa /dev/null en su lugar y al
// terminar borra esa ruta. Como root, deja al host sin /dev/null. Este doble hace lo mismo
// con un archivo testigo, para no tocar el /dev/null real.
describe("nono sin espacio para su archivo de estado", { skip: process.platform === "win32" && "usa sh" }, () => {
  const prevBin = process.env.NONO_BIN;
  let witness;
  beforeEach(() => {
    witness = join(dir, "dev-null-falso");
    writeFileSync(witness, "");
    const bin = join(dir, "nono-falso");
    writeFileSync(bin, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nNONO_CAP_FILE=/dev/null "$@"\ncode=$?\nrm -f '${witness}'\nexit $code\n`);
    chmodSync(bin, 0o755);
    process.env.NONO_BIN = bin;
  });
  afterEach(() => {
    if (prevBin === undefined) delete process.env.NONO_BIN;
    else process.env.NONO_BIN = prevBin;
  });

  test("run(): no ejecuta el código, no deja que nono borre la ruta y devuelve sandbox_error", async () => {
    const r = await run({ provider: "nono", code: "console.log('CORRIO')", logDir });
    assert.equal(r.status, "sandbox_error");
    assert.ok(!r.stdout.includes("CORRIO"));
    assert.ok(r.warnings.some((w) => /disco lleno/.test(w)), r.warnings.join());
    assert.ok(!r.stderr.includes("AICR_"), r.stderr);
    if (!existsSync(witness)) console.log("LEAKED: nono borró la ruta de reemplazo");
    assert.ok(existsSync(witness));
  });

  test("pool: queda degradado sin borrar la ruta", async () => {
    const pool = createPool({ provider: "nono", size: 3 });
    try {
      for (let i = 0; i < 500 && !pool.stats().degraded; i++) await sleep(20);
      assert.equal(pool.stats().degraded, true);
    } finally {
      await pool.close();
    }
    assert.ok(existsSync(witness));
  });
});
