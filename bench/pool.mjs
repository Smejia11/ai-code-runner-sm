// ¿Vale la pena el pool? Compara run() en frío con pool.run() en caliente.
// Sin dependencias: npm run build && node bench/pool.mjs   (nono en el PATH, Linux)
//
// 1. Latencia secuencial: N ejecuciones una tras otra (mediana y p95 del total y de bootMs).
// 2. Ráfagas concurrentes: C ejecuciones a la vez, R rondas (ejecuciones por segundo).
// 3. Memoria del host por proceso en espera (RSS y PSS de nono + node, de /proc).
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, run } from "../dist/index.js";

const N = Number(process.env.N ?? 40);
const C = Number(process.env.C ?? 8);
const R = Number(process.env.R ?? 5);
const logDir = mkdtempSync(join(tmpdir(), "aicr-poolbench-log-"));
const CODE = "let s = 0; for (let i = 0; i < 1e6; i++) s += i; console.log(s)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const fmt = (xs) => `mediana ${q(xs, 0.5).toFixed(0).padStart(4)} ms · p95 ${q(xs, 0.95).toFixed(0).padStart(4)} ms`;

async function waitIdle(pool, n) {
  while (pool.stats().idle < n) await sleep(10);
}

async function timed(fn) {
  let boot = null;
  const s = performance.now();
  const r = await fn((t) => { boot = t.phases.bootMs; });
  if (r.status !== "ok") throw new Error(`ejecución no ok: ${r.status} ${r.stderr}`);
  return { total: performance.now() - s, boot };
}

console.log(`Node ${process.version} · N=${N} secuenciales · ráfagas de ${C} × ${R}\n`);

// 1. Secuencial
const cold = [];
for (let i = 0; i < N + 3; i++) {
  const t = await timed((onTelemetry) => run({ provider: "nono", code: CODE, logDir, onTelemetry }));
  if (i >= 3) cold.push(t);
}
const pool = createPool({ provider: "nono", size: 2 });
await waitIdle(pool, 2);
const warm = [];
for (let i = 0; i < N + 3; i++) {
  // Entre ejecuciones se espera a que el reemplazo esté listo: mide el caso con el pool lleno.
  await waitIdle(pool, 2);
  const t = await timed((onTelemetry) => pool.run({ code: CODE, logDir, onTelemetry }));
  if (i >= 3) warm.push(t);
}
// Sin esperar al reemplazo: ejecuciones seguidas tan rápido como se pueda.
const back = [];
for (let i = 0; i < N; i++) back.push(await timed((onTelemetry) => pool.run({ code: CODE, logDir, onTelemetry })));
await pool.close();

console.log("1. Latencia secuencial (total de run(), incluye log)");
console.log(`   frío              total ${fmt(cold.map((x) => x.total))}   bootMs ${fmt(cold.map((x) => x.boot))}`);
console.log(`   pool lleno        total ${fmt(warm.map((x) => x.total))}   bootMs ${fmt(warm.map((x) => x.boot))}`);
console.log(`   pool sin esperar  total ${fmt(back.map((x) => x.total))}   bootMs ${fmt(back.map((x) => x.boot))}`);

// 2. Ráfagas concurrentes
async function burst(label, exec) {
  const s = performance.now();
  for (let r = 0; r < R; r++) await Promise.all(Array.from({ length: C }, () => exec()));
  const secs = (performance.now() - s) / 1000;
  console.log(`   ${label.padEnd(18)} ${((C * R) / secs).toFixed(1).padStart(5)} ejecuciones/s`);
}
console.log(`\n2. Ráfagas de ${C} simultáneas`);
await burst("frío", () => run({ provider: "nono", code: CODE, logDir }));
for (const size of [2, C]) {
  const p = createPool({ provider: "nono", size });
  await waitIdle(p, size);
  await burst(`pool size=${size}`, async () => {
    const r = await p.run({ code: CODE, logDir });
    if (r.status !== "ok") throw new Error(r.stderr);
  });
  const s = p.stats();
  await p.close();
  console.log(`   ${"".padEnd(18)} (calientes ${s.warmRuns}, en frío ${s.coldRuns})`);
}

// 3. Memoria por proceso en espera
function memOf(dir) {
  let rss = 0;
  let pss = 0;
  let procs = 0;
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (!readFileSync(`/proc/${d}/cmdline`, "latin1").includes(dir)) continue;
      const roll = readFileSync(`/proc/${d}/smaps_rollup`, "utf8");
      rss += Number(/^Rss:\s+(\d+)/m.exec(roll)?.[1] ?? 0);
      pss += Number(/^Pss:\s+(\d+)/m.exec(roll)?.[1] ?? 0);
      procs++;
    } catch {
      // terminó o no se puede leer
    }
  }
  return { rss: rss / 1024, pss: pss / 1024, procs };
}
console.log("\n3. Memoria del host con el pool en espera (nono + node por proceso)");
for (const size of [1, 4, 8]) {
  const dir = mkdtempSync(join(tmpdir(), "aicr-poolbench-"));
  const prev = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  const p = createPool({ provider: "nono", size });
  await waitIdle(p, size);
  await sleep(500);
  const m = memOf(dir);
  await p.close();
  process.env.TMPDIR = prev;
  rmSync(dir, { recursive: true, force: true });
  console.log(`   size=${size}: ${m.procs} procesos · RSS ${m.rss.toFixed(0)} MB (${(m.rss / size).toFixed(1)} MB c/u) · PSS ${m.pss.toFixed(0)} MB (${(m.pss / size).toFixed(1)} MB c/u)`);
}
rmSync(logDir, { recursive: true, force: true });
