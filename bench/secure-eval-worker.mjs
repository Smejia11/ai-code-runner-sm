// Compara esta librería con secure-eval-worker (worker threads). Ver SECURE-EVAL-WORKER.md.
// secure-eval-worker no es dependencia del proyecto: se instala aparte, sin guardarla.
// Uso: npm run build && npm install --no-save --ignore-scripts secure-eval-worker@0.2.0
//      node bench/secure-eval-worker.mjs      (N=30 SECONDS=3 ROUNDS=2)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createPool, run } from "../dist/index.js";

const N = Number(process.env.N ?? 30);
const SECONDS = Number(process.env.SECONDS ?? 3);
const ROUNDS = Number(process.env.ROUNDS ?? 2);
const C = 4;
const WARMUP = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { configureWorkerAdmission, runUntrustedCode } = await import("secure-eval-worker").catch((e) => {
  console.error(`No se pudo cargar secure-eval-worker: ${e.message}`);
  process.exit(1);
});
configureWorkerAdmission({ maxConcurrentWorkers: 16 });

// El mismo trabajo: allí el resultado se devuelve; aquí se imprime.
const loop = "let x = 0; for (let i = 0; i < 1e7; i++) x = (x * 31 + i) | 0;";
const work = {
  trivial: { value: "return 21 * 2", print: "console.log(21 * 2)" },
  cpu: { value: `${loop} return x`, print: `${loop} console.log(x)` },
};

const logDir = mkdtempSync(join(tmpdir(), "aicr-bench-log-"));
let pool;
async function fullPool() {
  while (pool.stats().idle < C) {
    if (pool.stats().degraded) throw new Error("los procesos del pool no arrancan");
    await sleep(5);
  }
}
const check = (r) => {
  if (r.status !== "ok" || r.stdout === "") throw new Error(`ejecución fallida: ${r.status} ${r.stderr}`);
};
const engines = {
  "secure-eval-worker": async (w) => {
    if (typeof (await runUntrustedCode(work[w].value, { timeoutMs: 10_000 })) !== "number") throw new Error("resultado inesperado");
  },
  "aicr en frío": async (w) => check(await run({ provider: "nono", code: work[w].print, logDir })),
  "aicr con pool": async (w) => check(await pool.run({ code: work[w].print, logDir })),
};
const names = Object.keys(engines);
const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.floor(values.length * p)].toFixed(1).padStart(6);

try {
  console.log(`Node ${process.version}`);
  console.log(`\n1. Latencia (${N} ejecuciones alternadas; el pool, con procesos listos)`);
  pool = createPool({ provider: "nono", size: C });
  for (const w of Object.keys(work)) {
    const times = Object.fromEntries(names.map((n) => [n, []]));
    for (let i = 0; i < N + WARMUP; i++) {
      for (const n of names) {
        await fullPool(); // en los tres: que la reposición del pool no compita con nadie
        const t = performance.now();
        await engines[n](w);
        if (i >= WARMUP) times[n].push(performance.now() - t);
      }
    }
    for (const n of names) console.log(`   ${w.padEnd(8)} ${n.padEnd(19)} mediana ${quantile(times[n], 0.5)} ms · p95 ${quantile(times[n], 0.95)} ms`);
  }
  await pool.close();

  console.log(`\n2. Carga continua, ${C} a la vez, ${SECONDS} s`);
  for (const w of Object.keys(work)) {
    for (let r = 0; r < ROUNDS; r++) {
      for (const n of names) {
        if (n === "aicr con pool") {
          pool = createPool({ provider: "nono", size: C });
          await fullPool();
        }
        let done = 0;
        const start = performance.now();
        await Promise.all(Array.from({ length: C }, async () => {
          while (performance.now() - start < SECONDS * 1000) {
            await engines[n](w);
            done++;
          }
        }));
        console.log(`   ${w.padEnd(8)} ${n.padEnd(19)} ${((done * 1000) / (performance.now() - start)).toFixed(1).padStart(5)} ejecuciones/s`);
        if (n === "aicr con pool") await pool.close();
      }
    }
  }
} finally {
  await pool?.close();
  rmSync(logDir, { recursive: true, force: true });
}
