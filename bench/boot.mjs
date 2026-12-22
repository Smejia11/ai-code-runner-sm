// Mide de dónde sale el tiempo de arranque de una ejecución con nono.
// Sin dependencias: node bench/boot.mjs  (requiere `npm run build` y nono en el PATH)
//
// Cada caso lanza el proceso RUNS veces (por defecto 15) y reporta mediana y mínimo.
// Las opciones de nono son las mismas que usa src/providers/nono.ts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../dist/index.js";

const RUNS = Number(process.env.RUNS ?? 15);
const NODE = process.execPath;
const NODE_ROOT = dirname(dirname(NODE));
const work = mkdtempSync(join(tmpdir(), "aicr-boot-"));
const logDir = mkdtempSync(join(tmpdir(), "aicr-boot-log-"));

const grants = ["--read", NODE_ROOT, "--allow", work, "--allow-cwd"];
const nono = (extra, cmd) => ["run", "--silent", "--block-net", "--isolate", "net,mounts", ...extra, ...grants, "--", ...cmd];
// Trampolín: nono lanza /bin/sh, que hace exec de node con los mismos argumentos.
const viaSh = (cmd) => ["/bin/sh", "-c", 'exec "$0" "$@"', ...cmd];

const env = { PATH: process.env.PATH, HOME: process.env.HOME };
function median(fn) {
  const t = [];
  for (let i = 0; i < RUNS; i++) {
    const s = performance.now();
    fn();
    t.push(performance.now() - s);
  }
  t.sort((a, b) => a - b);
  return { median: t[RUNS >> 1], min: t[0] };
}
const exec = (cmd, args) => () => execFileSync(cmd, args, { stdio: "ignore", cwd: work, env });

const cases = [
  ["node -e 0 (sin sandbox)", exec(NODE, ["-e", "0"])],
  ["nono run · /bin/true", exec("nono", nono([], ["/bin/true"]))],
  ["nono run · node -e 0 (actual)", exec("nono", nono([], [NODE, "-e", "0"]))],
  ["nono run --no-audit · node -e 0", exec("nono", nono(["--no-audit"], [NODE, "-e", "0"]))],
  ["nono run · sh → exec node -e 0", exec("nono", nono([], viaSh([NODE, "-e", "0"])))],
  ["nono run --no-audit · sh → exec node -e 0", exec("nono", nono(["--no-audit"], viaSh([NODE, "-e", "0"])))],
];

console.log(`Node ${process.version}, ${RUNS} ejecuciones por caso\n`);
console.log("caso".padEnd(44), "mediana", "  mínimo");
for (const [label, fn] of cases) {
  fn(); // calentamiento
  const r = median(fn);
  console.log(label.padEnd(44), `${r.median.toFixed(0).padStart(4)} ms  ${r.min.toFixed(0).padStart(4)} ms`);
}

const boot = [];
for (let i = 0; i < RUNS; i++) {
  await run({ provider: "nono", code: "0", logDir, onTelemetry: (t) => boot.push(t.phases) });
}
boot.sort((a, b) => a.bootMs - b.bootMs);
const mid = boot[RUNS >> 1];
console.log(`\nrun() con nono: bootMs ${mid.bootMs.toFixed(0)} ms, executeMs ${mid.executeMs.toFixed(0)} ms, totalMs ${mid.totalMs.toFixed(0)} ms (mediana por bootMs)`);

rmSync(work, { recursive: true, force: true });
rmSync(logDir, { recursive: true, force: true });
