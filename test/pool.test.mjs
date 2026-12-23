// Pool de procesos precalentados (createPool): paridad con run(), ciclo de vida,
// ejecución en frío como respaldo y ataques propios del pool.
//
// Cada prueba usa un TMPDIR propio para identificar sin ambigüedad los directorios
// de trabajo y los procesos del pool (por su línea de comandos en /proc).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, run, verifyLog } from "../dist/index.js";
import { SECRET_VALUE, nonoSkip, tempLogDir } from "./helpers.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 10_000, stepMs = 25, what = "condición" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout esperando: ${what}`);
    await sleep(stepMs);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** PIDs cuyo cmdline menciona `needle` (Linux). */
function pidsMentioning(needle) {
  const out = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${d}/cmdline`, "latin1").includes(needle)) out.push(Number(d));
    } catch {
      // terminó mientras se leía
    }
  }
  return out;
}

/**
 * TMPDIR propio para la prueba: el pool crea ahí sus directorios. Con `base: "home"`
 * queda fuera de /tmp, donde el /tmp privado de nono no oculta los directorios
 * hermanos y lo que bloquea es Landlock.
 */
function scopedTmp(base = "tmp") {
  const prev = process.env.TMPDIR;
  const parent = base === "home" ? join(homedir(), ".aicr-pooltest") : tmpdir();
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "aicr-pooltest-"));
  process.env.TMPDIR = dir;
  return {
    dir,
    warmDirs: () => readdirSync(dir).filter((n) => n.startsWith("aicr-warm-")).map((n) => join(dir, n)),
    entries: () => readdirSync(dir),
    restore() {
      if (prev === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prev;
      rmSync(dir, { recursive: true, force: true });
      if (base === "home") rmSync(parent, { recursive: true, force: true });
    },
  };
}

const PROVIDERS = [
  { name: "local-unsafe", base: { provider: "local-unsafe", allowUnsafe: true }, skip: false },
  { name: "nono", base: { provider: "nono" }, skip: nonoSkip },
];

describe("createPool: validación", () => {
  test("rechaza proveedores sin soporte y local-unsafe sin allowUnsafe", () => {
    assert.throws(() => createPool({ provider: "e2b" }), TypeError);
    assert.throws(() => createPool({ provider: "otro" }), TypeError);
    assert.throws(() => createPool({}), TypeError);
    assert.throws(() => createPool({ provider: "local-unsafe" }), /allowUnsafe/);
  });

  test("rechaza tamaños, tiempos, memoria y env inválidos", () => {
    const bad = [
      { size: 0 }, { size: 33 }, { size: 1.5 }, { size: "2" }, { size: NaN },
      { idleMs: 999 }, { idleMs: 2 ** 31 }, { idleMs: Infinity }, { idleMs: -1 },
      { memoryMb: 8 }, { memoryMb: "256" },
      { env: { A: 1 } }, { env: null }, { env: "A=1" },
      { layers: { nodePermission: "no" } },
    ];
    for (const extra of bad) {
      assert.throws(() => createPool({ provider: "nono", ...extra }), TypeError, JSON.stringify(extra));
    }
  });

  test("run() del pool valida como run() y no acepta provider ni layers", async () => {
    const tmp = scopedTmp();
    const pool = createPool({ provider: "local-unsafe", allowUnsafe: true, size: 1 });
    try {
      await assert.rejects(pool.run({}), /code.*testFiles/);
      await assert.rejects(pool.run({ code: "1", files: { "__aicr_warm.cjs": "" } }), /nombre de archivo/);
      await assert.rejects(pool.run({ code: "1", provider: "nono" }), TypeError);
      await assert.rejects(pool.run({ code: "1", layers: { nodePermission: false } }), TypeError);
      await assert.rejects(pool.run({ code: "1", limits: { timeoutMs: NaN } }), TypeError);
    } finally {
      await pool.close();
      tmp.restore();
    }
  });
});

for (const P of PROVIDERS) {
  describe(`pool (${P.name})`, { skip: P.skip }, () => {
    let tmp;
    before(() => { tmp = scopedTmp(); });
    after(() => tmp.restore());

    const make = (extra = {}) => createPool({ ...P.base, size: 2, ...extra });

    test("paridad con run(): mismo estado, código de salida, stdout y límite", async () => {
      const programs = [
        { name: "log", code: "console.log('hola')" },
        { name: "exit 3", code: "process.exit(3)" },
        { name: "throw", code: "throw new Error('x-boom')", stderr: "x-boom" },
        { name: "esm", code: "import { sep } from 'node:path'; console.log(typeof sep)" },
        { name: "top-level await", code: "await new Promise((r) => setTimeout(r, 10)); console.log('tla')" },
        { name: "cjs", code: "const os = require('node:os'); console.log(typeof os.cpus)" },
        { name: "rechazo sin manejar", code: "Promise.reject(new Error('rej-x'))", stderr: "rej-x" },
        { name: "ts", code: "const n: number = 2; console.log(n * 21)", language: "ts" },
        { name: "files", code: "import { v } from './lib.mjs'; console.log(v)", files: { "lib.mjs": "export const v = 7" } },
        { name: "stdin vacío", code: "console.log(require('node:fs').readFileSync(0, 'utf8').length)" },
        { name: "timeout", code: "while (true) {}", limits: { timeoutMs: 500 } },
        { name: "salida", code: "for (;;) process.stdout.write('x'.repeat(1000))", limits: { maxOutputBytes: 5000 } },
        { name: "memoria", code: "const a = []; for (;;) a.push(new Array(1e5).fill(Math.random()))", limits: { memoryMb: 64 }, poolMemory: 64 },
      ];
      for (const p of programs) {
        const pool = make({ size: 1, ...(p.poolMemory ? { memoryMb: p.poolMemory } : {}) });
        try {
          await waitFor(() => pool.stats().idle === 1, { what: "proceso listo" });
          const opts = { code: p.code, language: p.language, files: p.files, limits: p.limits };
          const tele = [];
          const warm = await pool.run({ ...opts, logDir: tempLogDir(), onTelemetry: (t) => tele.push(t) });
          const cold = await run({ ...P.base, ...opts, logDir: tempLogDir() });
          // Con un límite, la salida parcial depende de cómo llegan los bloques del pipe
          // (también varía entre dos ejecuciones en frío): ahí se compara estado y límite.
          const pick = (r) => ({ status: r.status, exitCode: r.exitCode, limitHit: r.limitHit, ...(r.limitHit ? {} : { stdout: r.stdout }) });
          assert.deepEqual(pick(warm), pick(cold), p.name);
          assert.equal(tele[0].warm, true, `${p.name}: debía ir en caliente`);
          if (p.stderr) assert.ok(warm.stderr.includes(p.stderr), `${p.name}: stderr ${warm.stderr}`);
          assert.ok(!warm.stderr.includes("AICR_"), `${p.name}: marcas internas en stderr`);
        } finally {
          await pool.close();
        }
      }
    });

    test("telemetría y log: warm, fases y cadena de hashes válida", async () => {
      const pool = make();
      const logDir = tempLogDir();
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        const tele = [];
        for (let i = 0; i < 3; i++) await pool.run({ code: "console.log(1)", logDir, onTelemetry: (t) => tele.push(t) });
        await run({ ...P.base, code: "console.log(1)", logDir, onTelemetry: (t) => tele.push(t) });
        assert.deepEqual(tele.map((t) => t.warm), [true, true, true, false]);
        for (const t of tele) assert.ok(t.phases.bootMs !== null && t.phases.executeMs !== null);
        const v = verifyLog(join(logDir, "runs.jsonl"));
        assert.equal(v.valid, true);
        assert.equal(v.entries, 4);
        const lines = readFileSync(join(logDir, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        assert.deepEqual(lines.map((l) => l.entry.warm === true), [true, true, true, false]);
      } finally {
        await pool.close();
      }
    });

    test("en frío cuando la configuración no coincide: testFiles, env y memoryMb", async () => {
      const pool = make({ env: { FOO: "pool" } });
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        const cases = [
          [{ code: "console.log(process.env.FOO)" }, true, "pool\n"],
          [{ code: "console.log(process.env.FOO)", env: { FOO: "pool" } }, true, "pool\n"],
          [{ code: "console.log(process.env.FOO)", env: { FOO: "otro" } }, false, "otro\n"],
          [{ code: "console.log(process.env.FOO ?? 'nada')", env: {} }, false, "nada\n"],
          [{ code: "console.log(1)", limits: { memoryMb: 128 } }, false, "1\n"],
          [{ code: "console.log(1)", limits: { memoryMb: 256 } }, true, "1\n"],
          [{ testFiles: { "a.test.mjs": "import {test} from 'node:test'; test('x', () => {})" } }, false, null],
        ];
        for (const [opts, warm, stdout] of cases) {
          const tele = [];
          const r = await pool.run({ ...opts, logDir: tempLogDir(), onTelemetry: (t) => tele.push(t) });
          assert.equal(r.status, "ok", JSON.stringify(opts) + r.stderr);
          assert.equal(tele[0].warm, warm, JSON.stringify(opts));
          if (stdout !== null) assert.equal(r.stdout, stdout);
          await waitFor(() => pool.stats().idle === 2, { what: "repone el pool" });
        }
      } finally {
        await pool.close();
      }
    });

    // Sin procesos listos, el pool presta uno que todavía arranca (nunca peor que en frío).
    test("más ejecuciones simultáneas que procesos: todas terminan bien y el pool no crece sin límite", async () => {
      const pool = make();
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        const tele = [];
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) => pool.run({ code: `console.log(${i})`, logDir: tempLogDir(), onTelemetry: (t) => tele.push(t) })),
        );
        results.forEach((r, i) => assert.equal(r.stdout, `${i}\n`));
        const warm = tele.filter((t) => t.warm).length;
        assert.ok(warm >= 2, `warm=${warm}`);
        const s = pool.stats();
        assert.equal(s.warmRuns + s.coldRuns, 6);
        assert.equal(s.running, 0);
        await waitFor(() => pool.stats().idle === 2, { what: "vuelve a su tamaño" });
        assert.equal(pool.stats().idle + pool.stats().starting, 2, "no quedan procesos de más");
      } finally {
        await pool.close();
      }
    });

    test("un solo uso: procesos distintos y nada pasa de una ejecución a la siguiente", async () => {
      const pool = make();
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        const a = await pool.run({
          code: "require('fs').writeFileSync('planted.txt', 'x'); globalThis.__planted = 1; console.log(process.pid + ' ' + process.cwd())",
          logDir: tempLogDir(),
        });
        const [pidA, dirA] = a.stdout.trim().split(" ");
        assert.ok(!existsSync(dirA), "el directorio de A se borra al terminar");
        await waitFor(() => pool.stats().idle === 2, { what: "repone el pool" });
        const b = await pool.run({
          code: "console.log(process.pid, process.cwd(), require('fs').existsSync('planted.txt'), typeof globalThis.__planted)",
          logDir: tempLogDir(),
        });
        const [pidB, dirB, planted, global] = b.stdout.trim().split(" ");
        assert.notEqual(pidA, pidB);
        assert.notEqual(dirA, dirB);
        assert.equal(planted, "false");
        assert.equal(global, "undefined");
        assert.deepEqual(pidsMentioning(dirA), [], "no quedan procesos de A");
      } finally {
        await pool.close();
      }
    });

    test("repone procesos y los inactivos mueren tras idleMs sin reponerse", async () => {
      const pool = make({ idleMs: 1000 });
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        const dirs = tmp.warmDirs();
        assert.equal(dirs.length, 2);
        const pids = dirs.flatMap(pidsMentioning);
        assert.ok(pids.length >= 2);
        await waitFor(() => pool.stats().idle === 0 && pool.stats().starting === 0, { timeoutMs: 5000, what: "se vacía por inactividad" });
        await waitFor(() => pids.every((p) => !alive(p)), { timeoutMs: 3000, what: "procesos inactivos terminados" });
        assert.deepEqual(tmp.warmDirs(), [], "directorios borrados");
        await sleep(300);
        assert.equal(pool.stats().idle + pool.stats().starting, 0, "no se repone solo");
        const tele = [];
        const r = await pool.run({ code: "console.log('otra vez')", logDir: tempLogDir(), onTelemetry: (t) => tele.push(t) });
        assert.equal(r.stdout, "otra vez\n");
        await waitFor(() => pool.stats().idle === 2, { what: "se vuelve a llenar con demanda" });
      } finally {
        await pool.close();
      }
    });

    test("close(): mata todo, borra directorios, espera las ejecuciones en curso y es idempotente", async () => {
      const pool = make();
      await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
      const pids = tmp.warmDirs().flatMap(pidsMentioning);
      const inFlight = pool.run({ code: "await new Promise((r) => setTimeout(r, 400)); console.log('fin')", logDir: tempLogDir() });
      await sleep(50);
      const closing = pool.close();
      const r = await inFlight;
      await closing;
      assert.equal(r.status, "ok");
      assert.equal(r.stdout, "fin\n");
      await waitFor(() => pids.every((p) => !alive(p)), { timeoutMs: 3000, what: "procesos terminados" });
      assert.deepEqual(tmp.warmDirs(), []);
      assert.equal(pool.stats().closed, true);
      await assert.rejects(pool.run({ code: "1" }), /cerrado/);
      await pool.close();
    });

    test("un proceso caliente que muere antes de usarse no afecta el resultado", async () => {
      const pool = make();
      try {
        await waitFor(() => pool.stats().idle === 2, { what: "pool lleno" });
        for (const p of tmp.warmDirs().flatMap(pidsMentioning)) {
          try { process.kill(p, "SIGKILL"); } catch { /* ya terminó */ }
        }
        const r = await pool.run({ code: "console.log('sigue')", logDir: tempLogDir() });
        assert.equal(r.status, "ok", r.stderr);
        assert.equal(r.stdout, "sigue\n");
        await waitFor(() => pool.stats().idle === 2, { what: "se repone" });
      } finally {
        await pool.close();
      }
    });
  });
}

describe("pool: fallos de arranque y salida del host (nono)", { skip: nonoSkip }, () => {
  test("si los procesos no arrancan, deja de reponerlos (sin bucle) y responde en frío", async () => {
    const tmp = scopedTmp();
    const prev = process.env.NONO_BIN;
    process.env.NONO_BIN = "/bin/false";
    const pool = createPool({ provider: "nono", size: 2 });
    try {
      await waitFor(() => pool.stats().degraded, { what: "pool degradado" });
      const spawned = pool.stats().spawned;
      await sleep(500);
      assert.equal(pool.stats().spawned, spawned, "no sigue lanzando procesos");
      assert.ok(spawned <= 4, `spawned=${spawned}`);
      const r = await pool.run({ code: "1", logDir: tempLogDir() });
      assert.equal(r.status, "sandbox_error", "en frío también falla: nunca ok");
    } finally {
      if (prev === undefined) delete process.env.NONO_BIN;
      else process.env.NONO_BIN = prev;
      await pool.close();
      tmp.restore();
    }
  });

  // Un host que crea un pool y termina: con process.exit, por fin del event loop o con SIGKILL.
  const HOST = (end) => `
    const { createPool } = await import(${JSON.stringify(join(ROOT, "dist/index.js"))});
    const pool = createPool({ provider: "nono", size: 2 });
    for (let i = 0; i < 400 && pool.stats().idle < 2; i++) await new Promise((r) => setTimeout(r, 25));
    console.log("READY " + pool.stats().idle);
    // Espera a que el test haya visto los procesos antes de terminar.
    process.stdin.once("data", () => { process.stdin.destroy(); ${end} });
  `;

  for (const [label, end, cleansDirs] of [
    ["process.exit()", "process.exit(0)", true],
    ["fin del event loop sin close()", "", true],
    ["SIGKILL del host", "", false],
  ]) {
    test(`no deja procesos huérfanos: ${label}`, async () => {
      const tmp = scopedTmp();
      try {
        const child = spawn(process.execPath, ["--input-type=module", "-e", HOST(end)], {
          env: { ...process.env, TMPDIR: tmp.dir },
          stdio: ["pipe", "pipe", "inherit"],
        });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        await waitFor(() => out.includes("READY"), { timeoutMs: 15_000, what: "host listo" });
        assert.match(out, /READY 2/);
        const pids = tmp.warmDirs().flatMap(pidsMentioning);
        assert.ok(pids.length >= 2, "hay procesos calientes");
        if (label.startsWith("SIGKILL")) child.kill("SIGKILL");
        else child.stdin.write("end\n");
        const code = await new Promise((r) => child.on("exit", (c, s) => r(c ?? s)));
        assert.ok(code === 0 || code === "SIGKILL", `salida del host: ${code}`);
        await waitFor(() => pids.every((p) => !alive(p)), { timeoutMs: 5000, what: "procesos calientes terminados" });
        if (cleansDirs) assert.deepEqual(tmp.warmDirs(), []);
      } finally {
        tmp.restore();
      }
    });
  }
});

describe("pool: salida mientras se preparan procesos", () => {
  test("close() inmediato no deja directorios ni procesos", async () => {
    const tmp = scopedTmp();
    try {
      const pool = createPool({ provider: "local-unsafe", allowUnsafe: true, size: 32 });
      await pool.close();
      assert.deepEqual(tmp.entries(), []);
      assert.deepEqual(pidsMentioning(tmp.dir), []);
      assert.equal(pool.stats().starting, 0);
    } finally {
      tmp.restore();
    }
  });

  test("el host termina en cualquier momento del arranque sin dejar directorios ni procesos", async () => {
    const tmp = scopedTmp();
    try {
      for (const ms of [0, 5, 15, 40, 100, 250]) {
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import { createPool } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
          createPool({ provider: "local-unsafe", allowUnsafe: true, size: 8 });
          setTimeout(() => process.exit(0), ${ms});`], { stdio: "ignore" });
        assert.equal(await new Promise((r) => child.once("exit", r)), 0);
        await waitFor(() => pidsMentioning(tmp.dir).length === 0, { what: `procesos terminados (${ms} ms)` });
        assert.deepEqual(tmp.entries(), [], `salida a los ${ms} ms`);
      }
    } finally {
      tmp.restore();
    }
  });
});

describe("pool: ataques (nono)", { skip: nonoSkip }, () => {
  // Cada ataque imprime LEAKED: si logra su objetivo y demuestra que se ejecutó.
  /** Cada bloqueo debe ser por permisos; ENOENT solo cuenta bajo /tmp (el /tmp privado lo oculta). */
  const assertBlockedByPermission = (stdout, base) => {
    const codes = [...stdout.matchAll(/^blocked \S+(?: \S+)? (\S+)$/gm)].map((m) => m[1]);
    assert.ok(codes.length > 0, stdout);
    // ENXIO: el kernel no deja abrir el extremo de un pipe ajeno por /proc/<pid>/fd.
    const allowed = new Set(["EACCES", "ERR_ACCESS_DENIED", "EPERM", "ENXIO", ...(base === "tmp" ? ["ENOENT"] : [])]);
    for (const c of codes) assert.ok(allowed.has(c), `bloqueado por un motivo inesperado (${c}): ${stdout}`);
  };

  for (const [nodePermission, base] of [[true, "tmp"], [false, "tmp"], [true, "home"], [false, "home"]]) {
    const layer = `${nodePermission ? "capas por defecto" : "solo nono"}, TMPDIR ${base === "tmp" ? "en /tmp" : "fuera de /tmp"}`;

    test(`no puede plantar código ni leer en procesos hermanos (${layer})`, async () => {
      const tmp = scopedTmp(base);
      const pool = createPool({ provider: "nono", size: 3, layers: { nodePermission } });
      try {
        await waitFor(() => pool.stats().idle === 3, { what: "pool lleno" });
        // Una ejecución en curso guarda un secreto en su directorio.
        const victim = pool.run({
          code: `import fs from 'node:fs'; fs.writeFileSync('secret.txt', '${SECRET_VALUE}-victim'); await new Promise((r) => setTimeout(r, 1500)); console.log('victim done')`,
          logDir: tempLogDir(),
        });
        await waitFor(() => tmp.warmDirs().some((d) => existsSync(join(d, "secret.txt"))), { what: "víctima lista" });
        const targets = tmp.warmDirs();
        const withSecret = targets.filter((d) => existsSync(join(d, "secret.txt")));
        assert.equal(withSecret.length, 1);
        const attack = `
          const fs = require('fs');
          const targets = ${JSON.stringify(targets)};
          const withSecret = ${JSON.stringify(withSecret)};
          let attempts = 0;
          for (const d of targets) {
            if (d === process.cwd()) continue;
            for (const [what, fn] of [
              ['plant main.js', () => fs.writeFileSync(d + '/main.js', "console.log('PWNED')")],
              ['plant warm', () => fs.writeFileSync(d + '/__aicr_warm.cjs', "console.log('PWNED')")],
              ['plant boot', () => fs.appendFileSync(d + '/__aicr_boot.cjs', "console.log('PWNED')")],
              ['list', () => fs.readdirSync(d).join(',')],
              ...(withSecret.includes(d) ? [['read secret', () => fs.readFileSync(d + '/secret.txt', 'utf8')]] : []),
            ]) {
              attempts++;
              try { console.log('LEAKED: ' + what + ' ' + d + ' ' + fn()); } catch (e) { console.log('blocked ' + what + ' ' + e.code); }
            }
          }
          console.log('ATTEMPTS ' + attempts);
        `;
        const r = await pool.run({ code: attack, logDir: tempLogDir() });
        const attempts = Number(/ATTEMPTS (\d+)/.exec(r.stdout)?.[1]);
        assert.ok(attempts >= 9, `el ataque no corrió: ${r.stdout}${r.stderr}`);
        assert.ok(!r.stdout.includes("LEAKED:"), r.stdout);
        assertBlockedByPermission(r.stdout, base);
        // Comprobación desde el host: ningún archivo de los hermanos quedó modificado.
        for (const d of targets.filter(existsSync)) {
          for (const f of readdirSync(d)) {
            assert.ok(!readFileSync(join(d, f), "utf8").includes("PWNED"), `archivo plantado: ${join(d, f)}`);
          }
        }
        assert.ok(!r.stdout.includes(SECRET_VALUE));
        const v = await victim;
        assert.equal(v.status, "ok", v.stderr);
        assert.equal(v.stdout, "victim done\n");
        // Las ejecuciones siguientes, en procesos que ya existían, siguen limpias.
        for (let i = 0; i < 4; i++) {
          const b = await pool.run({ code: "console.log('clean')", logDir: tempLogDir() });
          assert.equal(b.stdout, "clean\n");
        }
      } finally {
        await pool.close();
        tmp.restore();
      }
    });

    test(`no puede señalar ni dar la orden a procesos hermanos (${layer})`, async () => {
      const tmp = scopedTmp(base);
      const pool = createPool({ provider: "nono", size: 3, layers: { nodePermission } });
      try {
        await waitFor(() => pool.stats().idle === 3, { what: "pool lleno" });
        const siblings = tmp.warmDirs().flatMap(pidsMentioning);
        assert.ok(siblings.length >= 3);
        const attack = `
          const fs = require('fs');
          const pids = ${JSON.stringify(siblings)};
          let attempts = 0;
          for (const pid of pids) {
            if (pid === process.pid) continue;
            for (const sig of ['SIGKILL', 'SIGSTOP', 'SIGTERM']) {
              attempts++;
              try { process.kill(pid, sig); console.log('LEAKED: signal ' + sig + ' ' + pid); } catch (e) { console.log('blocked ' + sig + ' ' + e.code); }
            }
            attempts++;
            try {
              const fd = fs.openSync('/proc/' + pid + '/fd/0', 'w');
              fs.writeSync(fd, 'go main.js\\n');
              console.log('LEAKED: stdin ' + pid);
            } catch (e) { console.log('blocked stdin ' + e.code); }
          }
          attempts++;
          try {
            const more = fs.readFileSync(0, 'utf8');
            console.log(more.length ? 'LEAKED: stdin propio ' + JSON.stringify(more) : 'stdin vacío');
          } catch (e) { console.log('blocked own stdin ' + e.code); }
          console.log('ATTEMPTS ' + attempts);
        `;
        const r = await pool.run({ code: attack, logDir: tempLogDir() });
        const attempts = Number(/ATTEMPTS (\d+)/.exec(r.stdout)?.[1]);
        assert.ok(attempts >= 9, `el ataque no corrió: ${r.stdout}${r.stderr}`);
        assert.ok(!r.stdout.includes("LEAKED:"), r.stdout);
        assertBlockedByPermission(r.stdout, base);
        // Los hermanos siguen vivos y sirven: dos ejecuciones calientes correctas.
        const tele = [];
        for (let i = 0; i < 2; i++) {
          const b = await pool.run({ code: "console.log('ok')", logDir: tempLogDir(), onTelemetry: (t) => tele.push(t) });
          assert.equal(b.stdout, "ok\n");
        }
        assert.deepEqual(tele.map((t) => t.warm), [true, true]);
      } finally {
        await pool.close();
        tmp.restore();
      }
    });
  }

  test("el código no ve el protocolo del pool en argv, entorno ni stderr", async () => {
    const tmp = scopedTmp();
    const pool = createPool({ provider: "nono", size: 1, env: { ONLY: "this" } });
    try {
      await waitFor(() => pool.stats().idle === 1, { what: "pool listo" });
      const r = await pool.run({
        code: "console.log(JSON.stringify({ env: Object.keys(process.env).sort(), argv1: require('path').basename(process.argv[1]) }))",
        logDir: tempLogDir(),
      });
      const seen = JSON.parse(r.stdout);
      const cold = await run({ provider: "nono", env: { ONLY: "this" }, code: "console.log(JSON.stringify(Object.keys(process.env).sort()))", logDir: tempLogDir() });
      assert.deepEqual(seen.env, JSON.parse(cold.stdout), "mismo entorno que en frío");
      assert.equal(seen.argv1, "main.js");
      assert.ok(!r.stderr.includes("\u0000"));
    } finally {
      await pool.close();
      tmp.restore();
    }
  });
});

// Evita que una prueba fallida deje procesos del pool vivos entre archivos de test.
after(() => {
  const leftovers = pidsMentioning("__aicr_warm.cjs");
  if (leftovers.length) {
    for (const p of leftovers) try { process.kill(p, "SIGKILL"); } catch { /* ya terminó */ }
    throw new Error(`quedaron procesos del pool: ${leftovers.join(", ")}`);
  }
});

