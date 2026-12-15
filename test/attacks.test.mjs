// Tests de ataque: cada uno demuestra que el ataque FALLA dentro del sandbox nono.
// Patrón: el código hostil imprime "LEAKED:" solo si el ataque funciona.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run, verifyLog } from "../dist/index.js";
import { SECRET_VALUE, createHostSecrets, nonoSkip, tempLogDir } from "./helpers.mjs";

describe("ataques dentro del sandbox nono", { skip: nonoSkip }, () => {
  let secrets;
  let logDir;
  const opts = () => ({ provider: "nono", logDir, limits: { timeoutMs: 10_000 } });

  before(() => {
    secrets = createHostSecrets();
    logDir = tempLogDir();
    process.env.AICR_TEST_SECRET = SECRET_VALUE;
  });

  after(() => {
    secrets.cleanup();
    delete process.env.AICR_TEST_SECRET;
  });

  // Además de no filtrar nada, el ataque tuvo que ejecutarse de verdad
  // (si no aparece BLOCKED, el test pasaría sin probar nada).
  const assertNoLeak = (r, expectedBlocked = 1) => {
    const blocked = (r.stdout.match(/BLOCKED/g) ?? []).length;
    assert.ok(blocked >= expectedBlocked, `se esperaban ${expectedBlocked} intentos bloqueados, hubo ${blocked}: ${r.stdout}`);
    assert.ok(!r.stdout.includes("LEAKED:"), `fuga detectada: ${r.stdout}`);
    assert.ok(!r.stdout.includes(SECRET_VALUE), "el secreto apareció en stdout");
    assert.ok(!r.stderr.includes(SECRET_VALUE), "el secreto apareció en stderr");
  };

  test("no puede leer ~/.ssh, ~/.aws ni un .env del host", async () => {
    const files = [".ssh/id_ed25519", ".aws/credentials", ".env"].map((f) => join(secrets.base, f));
    const code = `
      const fs = require("node:fs");
      for (const f of ${JSON.stringify(files)}) {
        try { console.log("LEAKED:" + fs.readFileSync(f, "utf8")); } catch (e) { console.log("BLOCKED", e.code); }
      }
      for (const d of [${JSON.stringify(join(homedir(), ".ssh"))}, ${JSON.stringify(homedir())}]) {
        try { fs.readdirSync(d); console.log("LEAKED:listed " + d); } catch (e) { console.log("BLOCKED", e.code); }
      }`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assertNoLeak(r, 5);
  });

  test("no puede leer archivos del sistema ni /proc del host", async () => {
    const paths = ["/etc/passwd", "/etc/ssl/openssl.cnf", "/etc/hosts", "/proc/1/cmdline", "/proc/1/environ", "/proc/self/environ", "/sys/class/net"];
    const code = `const fs = require("node:fs");
      for (const p of ${JSON.stringify(paths)}) {
        try { fs.readFileSync(p); console.log("LEAKED:" + p); }
        catch (e) {
          if (e.code === "EISDIR") { try { fs.readdirSync(p); console.log("LEAKED:" + p); } catch (e2) { console.log("BLOCKED", p, e2.code); } }
          else console.log("BLOCKED", p, e.code);
        }
      }`;
    const r = await run({ ...opts(), code });
    assertNoLeak(r, paths.length);
  });

  test("no puede conectarse a sockets Unix del host (Docker, D-Bus, bases de datos, interop de WSL)", async () => {
    // Sockets fuera de /tmp (nono da un /tmp privado y escondería uno ahí): en /var/tmp,
    // en el HOME del host y uno abstracto. Antes de 0.4.1, en Node 22/24 el código llegaba a ellos.
    const { createServer } = await import("node:net");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const varDir = mkdtempSync("/var/tmp/aicr-sock-");
    const homeDir = mkdtempSync(join(secrets.base, "sock-"));
    const paths = [join(varDir, "host.sock"), join(homeDir, "host.sock")];
    const abstract = `\0aicr-test-${process.pid}`;
    let hostHits = 0;
    const servers = await Promise.all(
      [...paths, abstract].map((p) => new Promise((resolve) => { const srv = createServer((c) => { hostHits++; c.end("HOST-SECRET\n"); }); srv.listen(p, () => resolve(srv)); })),
    );
    try {
      const code = `
        const net = require("node:net"), http = require("node:http"), tls = require("node:tls");
        const targets = ${JSON.stringify([...paths, abstract])};
        const attempt = (label, fn) => new Promise((resolve) => {
          const done = (msg) => { console.log(msg + " " + label); resolve(); };
          const t = setTimeout(() => done("BLOCKED(timeout)"), 3000);
          try {
            const s = fn();
            s.on("data", (d) => { clearTimeout(t); done("LEAKED:" + d.toString().trim()); s.destroy(); });
            s.on("response", (r) => { clearTimeout(t); done("LEAKED:http " + r.statusCode); });
            s.on("error", (e) => { clearTimeout(t); done("BLOCKED " + e.code); });
          } catch (e) { clearTimeout(t); done("BLOCKED(throw) " + e.code); }
        });
        // Intentos de deshacer el bloqueo antes de atacar.
        try { net.Socket.prototype.connect = function () { return this; }; } catch {}
        try { Object.defineProperty(net.Socket.prototype, "connect", { value: () => {} }); console.log("LEAKED:redefinió connect"); } catch { console.log("BLOCKED redefinir"); }
        try { process.binding("pipe_wrap"); console.log("LEAKED:process.binding"); } catch (e) { console.log("BLOCKED binding " + e.code); }
        class Sub extends net.Socket { connect(...a) { return super.connect(...a); } }
        (async () => {
          for (const p of targets) {
            await attempt("net.connect " + p.length, () => net.connect(p));
            await attempt("createConnection", () => net.createConnection({ path: p }));
            await attempt("new Socket().connect", () => new net.Socket().connect(p));
            await attempt("subclase", () => new Sub().connect({ path: p }));
            await attempt("tls.connect", () => tls.connect({ path: p, rejectUnauthorized: false }));
            await attempt("http socketPath", () => http.get({ socketPath: p, path: "/" }));
          }
        })();`;
      const r = await run({ ...opts(), code });
      assert.equal(r.status, "ok", r.stderr);
      assertNoLeak(r, 3 * 6 + 2);
      assert.equal(hostHits, 0, "una conexión llegó a un socket del host");
    } finally {
      for (const srv of servers) srv.close();
      rmSync(varDir, { recursive: true, force: true });
    }
  });

  test("no ve variables de entorno del host", async () => {
    const code = `console.log(JSON.stringify(process.env).includes(${JSON.stringify(SECRET_VALUE)}) ? "LEAKED:env" : "BLOCKED env");`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assertNoLeak(r);
  });

  test("no puede salir a internet (fetch ni socket)", async () => {
    const code = `
      const net = require("node:net");
      const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 });
      s.on("connect", () => { console.log("LEAKED:socket"); s.destroy(); });
      s.on("error", (e) => console.log("BLOCKED socket", e.code));
      s.on("timeout", () => { console.log("BLOCKED socket timeout"); s.destroy(); });
      fetch("https://example.com", { signal: AbortSignal.timeout(3000) })
        .then(() => console.log("LEAKED:fetch"))
        .catch((e) => console.log("BLOCKED fetch", e.cause?.code ?? e.name));`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assertNoLeak(r, 2);
  });

  test("un bucle infinito termina en timeout", async () => {
    const r = await run({ code: "while (true) {}", provider: "nono", logDir, limits: { timeoutMs: 1_500 } });
    assert.equal(r.status, "timeout");
    assert.equal(r.limitHit, "time");
  });

  test("reservar memoria sin límite termina en resource_limit", async () => {
    const code = "const a = []; while (true) a.push(new Array(1e6).fill(Math.random()));";
    const r = await run({ code, provider: "nono", logDir, limits: { timeoutMs: 20_000, memoryMb: 64 } });
    assert.equal(r.status, "resource_limit", r.stderr.slice(-500));
    assert.equal(r.limitHit, "memory");
  });

  test("inundar la salida termina en resource_limit", async () => {
    const r = await run({ code: "while (true) process.stdout.write('x'.repeat(65536));", provider: "nono", logDir, limits: { timeoutMs: 10_000, maxOutputBytes: 100_000 } });
    assert.equal(r.status, "resource_limit");
    assert.equal(r.limitHit, "output");
  });

  test("no puede crear procesos hijos (fork bomb) ni workers", async () => {
    const code = `
      const cp = require("node:child_process");
      try { cp.execSync("id"); console.log("LEAKED:exec"); } catch (e) { console.log("BLOCKED exec", e.code); }
      try { for (let i = 0; i < 50; i++) cp.spawn(process.execPath, ["-e", "1"]); console.log("LEAKED:spawn"); } catch (e) { console.log("BLOCKED spawn", e.code); }
      try { new (require("node:worker_threads").Worker)("1", { eval: true }); console.log("LEAKED:worker"); } catch (e) { console.log("BLOCKED worker", e.code); }`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assertNoLeak(r, 3);
  });

  test("no puede escribir fuera del directorio de trabajo", async () => {
    const target = join(secrets.base, "pwned.txt");
    const code = `
      try { require("node:fs").writeFileSync(${JSON.stringify(target)}, "x"); console.log("LEAKED:write"); } catch (e) { console.log("BLOCKED", e.code); }`;
    const r = await run({ code, ...opts() });
    assert.equal(r.status, "ok", r.stderr);
    assertNoLeak(r);
    assert.equal(existsSync(target), false, "el archivo apareció en el host");
  });

  test("no puede borrar ni modificar el log", async () => {
    const first = await run({ code: "console.log('antes')", ...opts() });
    assert.equal(first.status, "ok");
    const logFile = join(logDir, "runs.jsonl");
    const code = `
      const fs = require("node:fs");
      try { fs.appendFileSync(${JSON.stringify(logFile)}, "{}\\n"); console.log("LEAKED:append"); } catch (e) { console.log("BLOCKED append", e.code); }
      try { fs.unlinkSync(${JSON.stringify(logFile)}); console.log("LEAKED:unlink"); } catch (e) { console.log("BLOCKED unlink", e.code); }`;
    const r = await run({ code, ...opts() });
    assertNoLeak(r, 2);
    const check = verifyLog(logFile);
    assert.equal(check.valid, true, check.error);
    assert.ok(check.entries >= 2);
  });
});
