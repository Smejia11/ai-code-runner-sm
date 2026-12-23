// Registro de procesos y `ai-runner ps`. Cada prueba usa un HOME propio, porque el
// registro vive en ~/.ai-code-runner/ps (os.homedir() lee HOME en cada llamada).
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPool, run } from "../dist/index.js";
import { SECRET_VALUE, nonoSkip } from "./helpers.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const INDEX = new URL("../dist/index.js", import.meta.url).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout esperando: ${what}`);
    await sleep(25);
  }
}

const realHome = homedir();
let home;
const psDir = () => join(home, ".ai-code-runner", "ps");
const files = () => (existsSync(psDir()) ? readdirSync(psDir()) : []);
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
const psJson = () => {
  const r = cli("ps", "--json");
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).processes;
};
const unsafe = () => ({ provider: "local-unsafe", allowUnsafe: true, logDir: join(home, "logs") });

/** Procesos auxiliares: se terminan siempre, porque uno vivo dejaría la suite esperando. */
const children = new Set();
function spawnChild(...args) {
  const child = spawn(...args);
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

beforeEach(() => {
  // Fuera de /tmp: así, en los ataques, lo que bloquea es Landlock y no el /tmp privado.
  const parent = join(realHome, ".aicr-pstest");
  mkdirSync(parent, { recursive: true });
  home = mkdtempSync(join(parent, "h-"));
  process.env.HOME = home;
});
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  process.env.HOME = realHome;
  rmSync(join(realHome, ".aicr-pstest"), { recursive: true, force: true });
});

describe("ai-runner ps", () => {
  test("sin procesos: mensaje, JSON vacío y salida 0", () => {
    const r = cli("ps");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No hay procesos/);
    assert.deepEqual(psJson(), []);
    assert.equal(existsSync(psDir()), false, "ps no escribe nada");
  });

  test("uso incorrecto sale con 64", () => {
    assert.equal(cli("ps", "algo.js").status, 64);
    assert.equal(cli("run", "x.js", "--watch").status, 64);
  });

  test("muestra una ejecución en frío y desaparece al terminar", async () => {
    const p = run({ ...unsafe(), code: "setTimeout(() => {}, 1500)", env: { TOKEN: SECRET_VALUE } });
    const [row] = await waitFor(() => { const x = psJson(); return x[0]?.state === "running" && x; }, "en ejecución");
    assert.equal(row.provider, "local-unsafe");
    assert.equal(row.warm, false);
    assert.equal(row.hostPid, process.pid);
    assert.ok(row.pid > 0 && row.elapsedMs >= 0);
    if (process.platform === "linux") assert.ok(row.rssBytes > 1e6);
    const table = cli("ps").stdout;
    assert.match(table, /PID\s+ESTADO\s+PROVEEDOR\s+TIEMPO\s+MEMORIA\s+LOG ID/);
    assert.match(table, new RegExp(`${row.pid}\\s+ejecutando\\s+local-unsafe .*${row.logId}`));
    // Solo metadatos, en un archivo que solo lee su dueño.
    const file = join(psDir(), files()[0]);
    assert.ok(!readFileSync(file, "utf8").includes(SECRET_VALUE));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(psDir()).mode & 0o777, 0o700);
    assert.equal((await p).logId, row.logId);
    assert.deepEqual(psJson(), []);
    await waitFor(() => files().length === 0, "el registro se borra");
  });

  test("pool: en espera, ejecutando con su logId, y vacío tras close()", async () => {
    const pool = createPool({ provider: "local-unsafe", allowUnsafe: true, size: 2 });
    try {
      await waitFor(() => pool.stats().idle === 2, "pool lleno");
      // El registro se escribe agrupado, unos milisegundos después de cada cambio.
      const idle = await waitFor(() => { const x = psJson(); return x.filter((r) => r.state === "idle").length === 2 && x; }, "registro al día");
      assert.deepEqual(idle.map((x) => [x.state, x.warm, x.logId]), [["idle", true, null], ["idle", true, null]]);
      const p = pool.run({ code: "setTimeout(() => {}, 1500)", logDir: join(home, "logs") });
      const row = await waitFor(() => psJson().find((x) => x.state === "running"), "en ejecución");
      assert.ok(idle.some((x) => x.pid === row.pid), "es uno de los que esperaban");
      assert.equal((await p).logId, row.logId);
    } finally {
      await pool.close();
    }
    assert.deepEqual(psJson(), []);
    await waitFor(() => files().length === 0, "el registro se borra");
  });

  test("ignora registros viejos, PID reutilizados y archivos corruptos; el siguiente host los limpia", { skip: process.platform !== "linux" && "usa /proc" }, async () => {
    const child = spawnChild(process.execPath, ["--input-type=module", "-e", `
      const { createPool } = await import(${JSON.stringify(INDEX)});
      const pool = createPool({ provider: "local-unsafe", allowUnsafe: true, size: 1 });
      while (pool.stats().idle < 1) await new Promise((r) => setTimeout(r, 10));
      console.log("READY"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TMPDIR: home } }); // morirá con SIGKILL: sus carpetas quedan en `home`
    await new Promise((r) => child.stdout.once("data", r));
    // El registro se escribe agrupado, unos milisegundos después de cada cambio.
    await waitFor(() => psJson().length === 1, "proceso caliente en el registro");
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    await waitFor(() => psJson().length === 0, "proceso caliente terminado");
    const [stale] = files();
    assert.ok(stale, "el registro queda: el host murió sin limpiar y ps no borra");

    // PID vivo (este proceso) con otra hora de inicio: es un PID reutilizado.
    const reg = JSON.parse(readFileSync(join(psDir(), stale), "utf8"));
    reg.processes[0].pid = process.pid;
    writeFileSync(join(psDir(), "reused.json"), JSON.stringify(reg));
    writeFileSync(join(psDir(), "corrupt.json"), "{");
    writeFileSync(join(psDir(), "types.json"), JSON.stringify({ ...reg, processes: [null, { pid: "1" }, { ...reg.processes[0], pid: -1 }] }));
    assert.deepEqual(psJson(), []);

    // Cada host limpia una vez, al anotar su primer proceso: hace falta uno nuevo.
    const code = join(home, "ok.js");
    writeFileSync(code, "1");
    assert.equal(cli("run", code, "--provider", "local-unsafe", "--allow-unsafe").status, 0);
    assert.ok(!files().includes(stale) && !files().includes("reused.json"), `quedan: ${files()}`);
  });

  test("ignora archivos enormes y tuberías con nombre sin bloquearse", { skip: process.platform === "win32" && "usa mkfifo" }, async () => {
    const p = run({ ...unsafe(), code: "setTimeout(() => {}, 1500)" });
    await waitFor(() => psJson()[0]?.state === "running", "en ejecución");
    const valid = readFileSync(join(psDir(), files()[0]), "utf8");
    // Contenido válido pero por encima de 1 MiB: si se leyera, el proceso saldría dos veces.
    writeFileSync(join(psDir(), "huge.json"), valid + " ".repeat(1024 * 1024));
    assert.equal(spawnSync("mkfifo", [join(psDir(), "fifo.json")]).status, 0);
    const r = spawnSync(process.execPath, [CLI, "ps", "--json"], { encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 0, `ps se bloqueó o falló: ${r.signal} ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).processes.length, 1);
    await p;
  });

  test("un registro manipulado no inyecta secuencias de terminal", async () => {
    const p = run({ ...unsafe(), code: "setTimeout(() => {}, 1200)" });
    await waitFor(() => psJson()[0]?.state === "running", "en ejecución");
    const reg = JSON.parse(readFileSync(join(psDir(), files()[0]), "utf8"));
    const evil = "\u001b]0;PWNED\u0007";
    reg.processes = [{ ...reg.processes[0], logId: evil }, { ...reg.processes[0], provider: evil }, { ...reg.processes[0], state: evil }];
    writeFileSync(join(psDir(), "evil.json"), JSON.stringify(reg));
    const r = cli("ps");
    assert.equal(r.status, 0, r.stderr);
    if (r.stdout.includes("PWNED")) console.log("LEAKED: secuencia de terminal");
    assert.ok(!r.stdout.includes("PWNED") && !r.stdout.includes("\u001b"));
    assert.equal(psJson().length, 1, "el registro válido se sigue viendo");
    await p;
  });

  test("si el registro no se puede escribir, la ejecución no cambia", async () => {
    writeFileSync(join(home, ".ai-code-runner"), "no es un directorio");
    const r = await run({ ...unsafe(), code: "console.log(1)" });
    assert.equal(r.status, "ok");
    assert.equal(r.stdout, "1\n");
    chmodSync(join(home, ".ai-code-runner"), 0o600);
    assert.equal(cli("ps").status, 0);
  });

  test("--watch refresca y termina con SIGINT; con --json emite una línea por refresco", async () => {
    for (const args of [["ps", "--watch"], ["ps", "--watch", "--json"]]) {
      const child = spawnChild(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      const count = () => (args.includes("--json") ? out.split("\n").length - 1 : out.split("No hay procesos").length - 1);
      await waitFor(() => count() >= 2, `dos refrescos de ${args.join(" ")}`);
      child.kill("SIGINT");
      const code = await new Promise((r) => child.once("exit", (c, s) => r(c ?? s)));
      assert.equal(code, 0);
      assert.ok(!out.includes("\u001b"), "sin terminal no limpia la pantalla");
      if (args.includes("--json")) for (const l of out.trim().split("\n")) assert.deepEqual(JSON.parse(l), { processes: [] });
    }
  });

  test("--watch termina si se cierra la tubería", async () => {
    const child = spawnChild(process.execPath, [CLI, "ps", "--watch"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err += d; });
    await new Promise((r) => child.stdout.once("data", r));
    child.stdout.destroy();
    const code = await new Promise((r) => child.once("exit", (c, s) => r(c ?? s)));
    assert.equal(code, 0);
    assert.equal(err, "");
  });
});

describe("registro de procesos: ataques (nono)", { skip: nonoSkip }, () => {
  for (const nodePermission of [true, false]) {
    test(`el código no puede leer, modificar ni borrar el registro (${nodePermission ? "capas por defecto" : "solo nono"})`, async () => {
      const attack = `
        const fs = require('fs');
        const dir = ${JSON.stringify(psDir())};
        let attempts = 0;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        for (const [what, fn] of [
          ['list', () => fs.readdirSync(dir)],
          ['plant', () => fs.writeFileSync(dir + '/evil.json', '{}')],
          ['remove', () => fs.rmSync(dir, { recursive: true })],
        ]) {
          attempts++;
          try { fn(); console.log('LEAKED: ' + what); } catch (e) { console.log('blocked ' + what + ' ' + e.code); }
        }
        console.log('ATTEMPTS ' + attempts);
        Atomics.wait(wait, 0, 0, 1500);
      `;
      const p = run({ provider: "nono", layers: { nodePermission }, code: attack, logDir: join(home, "logs") });
      const row = await waitFor(() => psJson().find((x) => x.state === "running"), "en ejecución");
      assert.equal(row.provider, "nono");
      await sleep(300);
      assert.equal(psJson().length, 1, "el registro sigue intacto durante el ataque");
      const r = await p;
      assert.match(r.stdout, /ATTEMPTS 3/, `el ataque no corrió: ${r.stderr}`);
      assert.ok(!r.stdout.includes("LEAKED:"), r.stdout);
      for (const m of r.stdout.matchAll(/^blocked \S+ (\S+)$/gm)) assert.match(m[1], /^(EACCES|EPERM|ERR_ACCESS_DENIED)$/, r.stdout);
      await waitFor(() => files().length === 0, "el registro se borra");
    });
  }
});
