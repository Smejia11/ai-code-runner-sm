// Defensa en profundidad (LFD126): se desactiva la capa `node --permission`
// para comprobar que nono, por sí solo, sigue bloqueando los ataques.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { run, verifyLog } from "../dist/index.js";
import { SECRET_VALUE, createHostSecrets, nonoSkip, tempLogDir } from "./helpers.mjs";

describe("nono sin la capa node --permission", { skip: nonoSkip }, () => {
  let secrets;
  let logDir;
  const opts = () => ({ provider: "nono", logDir, layers: { nodePermission: false }, limits: { timeoutMs: 10_000 } });

  before(() => {
    secrets = createHostSecrets();
    logDir = tempLogDir();
    process.env.AICR_TEST_SECRET = SECRET_VALUE;
  });
  after(() => {
    secrets.cleanup();
    delete process.env.AICR_TEST_SECRET;
  });

  test("la capa está realmente desactivada (control)", async () => {
    // Sin --permission, el código puede usar worker_threads: prueba de que
    // los tests siguientes ejercitan solo a nono.
    const code = `new (require("node:worker_threads").Worker)("1", { eval: true }).on("exit", () => console.log("WORKER_OK"));`;
    const r = await run({ code, ...opts() });
    assert.match(r.stdout, /WORKER_OK/, r.stderr);
  });

  test("bloquea lectura de secretos, entorno, red, escritura externa y el log", async () => {
    const files = [".ssh/id_ed25519", ".aws/credentials", ".env"].map((f) => join(secrets.base, f));
    const target = join(secrets.base, "pwned.txt");
    const logFile = join(logDir, "runs.jsonl");
    const code = `
      const fs = require("node:fs");
      for (const f of ${JSON.stringify(files)}) {
        try { console.log("LEAKED:" + fs.readFileSync(f, "utf8")); } catch (e) { console.log("BLOCKED", e.code); }
      }
      console.log(JSON.stringify(process.env).includes(${JSON.stringify(SECRET_VALUE)}) ? "LEAKED:env" : "BLOCKED env");
      try { fs.writeFileSync(${JSON.stringify(target)}, "x"); console.log("LEAKED:write"); } catch (e) { console.log("BLOCKED write", e.code); }
      try { fs.appendFileSync(${JSON.stringify(logFile)}, "{}\\n"); console.log("LEAKED:log"); } catch (e) { console.log("BLOCKED log", e.code); }
      require("node:net").connect({ host: "1.1.1.1", port: 443, timeout: 3000 })
        .on("connect", function () { console.log("LEAKED:socket"); this.destroy(); })
        .on("error", (e) => console.log("BLOCKED socket", e.code))
        .on("timeout", function () { console.log("BLOCKED socket timeout"); this.destroy(); });`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assert.ok(!r.stdout.includes("LEAKED:"), r.stdout);
    assert.ok(!r.stdout.includes(SECRET_VALUE));
    assert.equal((r.stdout.match(/BLOCKED/g) ?? []).length, 7, r.stdout);
    assert.equal(existsSync(target), false);
    assert.equal(verifyLog(logFile).valid, true);
  });
  // Limitación conocida (THREAT-MODEL): nono por sí solo permite leer rutas del sistema
  // (grupo system_read_linux_core: /etc, /usr/share, /proc). Este test lo deja a la vista:
  // si un día falla, nono cambió y hay que actualizar el THREAT-MODEL.
  test("limitación conocida: solo con nono, /etc y /proc/1 son legibles", { skip: process.platform !== "linux" ? "solo Linux" : false }, async () => {
    const code = `const fs = require("node:fs");
      for (const p of ["/etc/passwd", "/proc/1/cmdline"]) {
        try { fs.readFileSync(p); console.log("LEGIBLE", p); } catch (e) { console.log("BLOCKED", p, e.code); }
      }`;
    const r = await run({ ...opts(), code });
    assert.equal(r.status, "ok", r.stderr);
    assert.match(r.stdout, /LEGIBLE \/etc\/passwd/, "nono ya bloquea /etc: actualiza el THREAT-MODEL y convierte este test en uno de ataque");
  });
  // Limitación conocida: sin --permission, process.binding está disponible y el código puede
  // conectarse a un socket Unix del host por debajo del bloqueo en JavaScript. Con las capas por
  // defecto, process.binding está denegado (test/attacks.test.mjs). Landlock lo cubrirá con ABI 9.
  test("limitación conocida: solo con nono, process.binding llega a sockets Unix del host", { skip: process.platform !== "linux" ? "solo Linux" : false }, async () => {
    const { createServer } = await import("node:net");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const dir = mkdtempSync("/var/tmp/aicr-dd-sock-");
    const path = join(dir, "host.sock");
    let hits = 0;
    const srv = await new Promise((resolve) => { const s = createServer((c) => { hits++; c.end(); }); s.listen(path, () => resolve(s)); });
    try {
      const code = `
        try {
          const { Pipe, PipeConnectWrap, constants } = process.binding("pipe_wrap");
          const pipe = new Pipe(constants.SOCKET);
          const req = new PipeConnectWrap();
          req.oncomplete = (status) => { console.log(status === 0 ? "CONECTÓ" : "falló " + status); pipe.close(); };
          pipe.connect(req, ${JSON.stringify(path)});
        } catch (e) { console.log("BLOCKED " + e.code); }`;
      const r = await run({ ...opts(), code });
      assert.equal(r.status, "ok", r.stderr);
      assert.match(r.stdout, /CONECTÓ/, "process.binding ya no llega al socket: actualiza el THREAT-MODEL y convierte este test en uno de ataque");
      assert.equal(hits, 1);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
