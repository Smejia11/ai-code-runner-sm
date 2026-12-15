// Benchmark: secure-eval-worker (worker thread en el mismo proceso) vs
// ai-code-runner-sm (proceso aparte, con y sin nono). Mismo trabajo, misma máquina.
// Uso: ver bench/README.md. Requiere Node 26.5.1–26.8.x (por secure-eval-worker) y nono.
import { runUntrustedCode } from "secure-eval-worker";
import { run } from "../dist/index.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const N = Number(process.env.N ?? 30);
const WARMUP = 3;
const logDir = mkdtempSync(join(tmpdir(), "bench-logs-"));

const CPU = "let s = 0; for (let i = 1; i <= 5_000_000; i++) s += Math.sqrt(i);";

const runners = {
  "secure-eval-worker": {
    trivial: async () => runUntrustedCode("return 42", { timeoutMs: 5_000 }),
    cpu: async () => runUntrustedCode(`${CPU} return Math.round(s);`, { timeoutMs: 10_000 }),
  },
  "ai-code-runner-sm (nono)": {
    trivial: async () => check(await run({ provider: "nono", code: "console.log(42)", logDir })),
    cpu: async () => check(await run({ provider: "nono", code: `${CPU} console.log(Math.round(s))`, logDir, limits: { timeoutMs: 10_000 } })),
  },
  "ai-code-runner-sm (local-unsafe, solo proceso)": {
    trivial: async () => check(await run({ provider: "local-unsafe", allowUnsafe: true, code: "console.log(42)", logDir })),
    cpu: async () => check(await run({ provider: "local-unsafe", allowUnsafe: true, code: `${CPU} console.log(Math.round(s))`, logDir, limits: { timeoutMs: 10_000 } })),
  },
};

function check(r) {
  if (r.status !== "ok") throw new Error(`run falló: ${r.status} ${r.stderr}`);
  return Number(r.stdout.trim());
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
function stats(times) {
  const s = [...times].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { p50: pct(s, 50), p95: pct(s, 95), mean, min: s[0], max: s.at(-1) };
}

async function sequential(fn) {
  for (let i = 0; i < WARMUP; i++) await fn();
  const times = [];
  for (let i = 0; i < N; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  return stats(times);
}

async function throughput(fn, total = 40, concurrency = 4) {
  for (let i = 0; i < WARMUP; i++) await fn();
  let next = 0;
  const t = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        next++;
        await fn();
      }
    }),
  );
  const ms = performance.now() - t;
  return { total, concurrency, ms, perSecond: (total / ms) * 1000 };
}

const results = { node: process.version, N, scenarios: {} };
// Comprobación de resultados idénticos antes de medir.
const expectedCpu = await runners["secure-eval-worker"].cpu();
for (const [name, r] of Object.entries(runners)) {
  const value = await r.cpu();
  if (value !== expectedCpu) throw new Error(`${name} devolvió ${value}, esperado ${expectedCpu}`);
}
for (const [name, r] of Object.entries(runners)) {
  const rssBefore = process.memoryUsage().rss;
  results.scenarios[name] = {
    trivial: await sequential(r.trivial),
    cpu: await sequential(r.cpu),
    throughput: await throughput(r.trivial),
    hostRssDeltaMb: (process.memoryUsage().rss - rssBefore) / 1024 / 1024,
  };
  console.error(`listo: ${name}`);
}
console.log(JSON.stringify(results, null, 2));
