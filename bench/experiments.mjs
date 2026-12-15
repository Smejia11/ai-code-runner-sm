// Experimentos de seguimiento del benchmark (ver bench/README.md):
//   node --expose-gc --no-warnings experiments.mjs cpu          → barrido de carga de CPU
//   node --expose-gc --no-warnings experiments.mjs concurrency  → barrido de concurrencia
//   node --expose-gc --no-warnings experiments.mjs memory       → memoria en ejecuciones largas
import { configureWorkerAdmission, runUntrustedCode } from "secure-eval-worker";
import { run } from "../dist/index.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const logDir = mkdtempSync(join(tmpdir(), "bench-exp-"));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// El cálculo mide su propio tiempo desde dentro y devuelve "resultado:ms".
const work = (iterations) =>
  `const t0 = performance.now(); let s = 0; for (let i = 1; i <= ${iterations}; i++) s += Math.sqrt(i); const ms = performance.now() - t0;`;

const runners = {
  "secure-eval-worker": async (iterations) => {
    const out = await runUntrustedCode(`${work(iterations)} return Math.round(s) + ":" + ms;`, { timeoutMs: 60_000 });
    return out;
  },
  "ai-code-runner-sm (nono)": async (iterations) => {
    const r = await run({ provider: "nono", code: `${work(iterations)} console.log(Math.round(s) + ":" + ms)`, logDir, limits: { timeoutMs: 60_000 } });
    if (r.status !== "ok") throw new Error(`${r.status}: ${r.stderr}`);
    return r.stdout.trim();
  },
  "node sin sandbox (referencia)": async (iterations) => {
    const r = await run({ provider: "local-unsafe", allowUnsafe: true, code: `${work(iterations)} console.log(Math.round(s) + ":" + ms)`, logDir, limits: { timeoutMs: 60_000 } });
    if (r.status !== "ok") throw new Error(`${r.status}: ${r.stderr}`);
    return r.stdout.trim();
  },
};

async function cpuSweep() {
  // ~10, 50, 100 y 500 ms de cálculo en node sin sandbox en la máquina de medición.
  const sizes = [4_000_000, 20_000_000, 40_000_000, 200_000_000];
  const N = Number(process.env.N ?? 10);
  const out = {};
  for (const size of sizes) {
    out[size] = {};
    let expected;
    for (const [name, fn] of Object.entries(runners)) {
      await fn(size); // calentamiento
      const totals = [];
      const inner = [];
      for (let i = 0; i < N; i++) {
        const t = performance.now();
        const [value, ms] = String(await fn(size)).split(":");
        totals.push(performance.now() - t);
        inner.push(Number(ms));
        expected ??= value;
        if (value !== expected) throw new Error(`${name} devolvió ${value}, esperado ${expected}`);
      }
      out[size][name] = { totalP50: median(totals), computeP50: median(inner) };
      console.error(`cpu ${size} ${name}: total ${median(totals).toFixed(0)} ms, cálculo ${median(inner).toFixed(0)} ms`);
    }
  }
  return out;
}

async function concurrencySweep() {
  const levels = [1, 2, 4, 8];
  const total = 24;
  configureWorkerAdmission({ maxConcurrentWorkers: 8 });
  const out = {};
  for (const [name, fn] of Object.entries(runners)) {
    out[name] = {};
    await fn(1);
    for (const c of levels) {
      let next = 0;
      const t = performance.now();
      await Promise.all(Array.from({ length: c }, async () => { while (next < total) { next++; await fn(1); } }));
      const ms = performance.now() - t;
      out[name][c] = (total / ms) * 1000;
      console.error(`concurrencia ${c} ${name}: ${out[name][c].toFixed(1)}/s`);
    }
  }
  return out;
}

async function memoryRun() {
  const counts = { "secure-eval-worker": Number(process.env.SEW_RUNS ?? 1000), "ai-code-runner-sm (nono)": Number(process.env.OURS_RUNS ?? 500) };
  const out = {};
  for (const [name, runs] of Object.entries(counts)) {
    globalThis.gc?.();
    const samples = [{ runs: 0, rssMb: process.memoryUsage().rss / 1048576 }];
    for (let i = 1; i <= runs; i++) {
      await runners[name](1);
      if (i % Math.max(1, Math.floor(runs / 10)) === 0) {
        globalThis.gc?.();
        samples.push({ runs: i, rssMb: process.memoryUsage().rss / 1048576 });
      }
    }
    out[name] = samples;
    console.error(`memoria ${name}: ${samples.map((s) => `${s.runs}→${s.rssMb.toFixed(0)}MB`).join(" ")}`);
  }
  return out;
}

const which = process.argv[2];
const experiments = { cpu: cpuSweep, concurrency: concurrencySweep, memory: memoryRun };
if (!experiments[which]) throw new Error("uso: experiments.mjs cpu|concurrency|memory");
console.log(JSON.stringify({ experiment: which, node: process.version, gc: typeof globalThis.gc === "function", result: await experiments[which]() }, null, 2));
