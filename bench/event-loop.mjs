// Cuánto bloquea la librería el event loop del host con muchas ejecuciones a la vez.
// Uso: npm run build && node bench/event-loop.mjs   (C=1,10,50 R=3)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createPool, run } from "../dist/index.js";

const levels = (process.env.C ?? "1,10,50").split(",").map(Number);
const rounds = Number(process.env.R ?? 3);
const logDir = mkdtempSync(join(tmpdir(), "aicr-bench-log-"));
const code = "setTimeout(() => console.log(1), 100)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function measure(label, c, exec) {
  let pause = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    pause = Math.max(pause, now - last);
    last = now;
  }, 1);
  const start = performance.now();
  const results = await Promise.all(Array.from({ length: c }, exec));
  const total = performance.now() - start;
  clearInterval(timer);
  const failed = results.filter((r) => r.status !== "ok").length;
  console.log(`${label.padEnd(5)} C=${String(c).padEnd(3)} pausa máxima ${pause.toFixed(0).padStart(5)} ms · tanda ${total.toFixed(0).padStart(5)} ms · fallos ${failed}`);
}

try {
  for (const c of levels) {
    for (let r = 0; r < rounds; r++) {
      await measure("frío", c, () => run({ provider: "nono", code, logDir }));
      const size = Math.min(c, 32);
      const pool = createPool({ provider: "nono", size });
      while (pool.stats().idle < size) {
        if (pool.stats().degraded) throw new Error("los procesos del pool no arrancan (¿disco lleno?)");
        await sleep(20);
      }
      await measure("pool", c, () => pool.run({ code, logDir }));
      await pool.close();
    }
  }
} finally {
  rmSync(logDir, { recursive: true, force: true });
}
