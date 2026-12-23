import { listProcesses, type ProcessInfo, type ProcessState } from "./registry.js";

const REFRESH_MS = 1000;
const LABEL: Record<ProcessState, string> = { starting: "arrancando", idle: "en espera", running: "ejecutando" };

export function formatElapsed(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

export function formatTable(processes: ProcessInfo[]): string {
  if (processes.length === 0) return "No hay procesos de ai-code-runner-sm en ejecución.";
  const rows = [
    ["PID", "ESTADO", "PROVEEDOR", "TIEMPO", "MEMORIA", "LOG ID"],
    ...processes.map((p) => [
      String(p.pid),
      LABEL[p.state],
      p.provider,
      formatElapsed(p.elapsedMs),
      p.rssBytes === null ? "-" : `${Math.round(p.rssBytes / 1024 / 1024)} MB`,
      p.logId ?? "-",
    ]),
  ];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** `ai-runner ps`. Con `watch`, refresca cada segundo hasta Ctrl+C o hasta que se cierre la salida. */
export async function ps(opts: { watch: boolean; json: boolean }): Promise<number> {
  if (!opts.watch) {
    const processes = listProcesses();
    console.log(opts.json ? JSON.stringify({ processes }, null, 2) : formatTable(processes));
    return 0;
  }
  return new Promise((resolve) => {
    const render = () => {
      const processes = listProcesses();
      if (opts.json) return process.stdout.write(`${JSON.stringify({ processes })}\n`);
      const clear = process.stdout.isTTY ? "\u001b[H\u001b[2J" : "";
      process.stdout.write(`${clear}${formatTable(processes)}\n${process.stdout.isTTY ? "\nCtrl+C para salir" : ""}\n`);
    };
    const timer = setInterval(render, REFRESH_MS);
    const stop = () => {
      clearInterval(timer);
      resolve(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.stdout.once("error", stop); // por ejemplo, EPIPE con `| head`
    render();
  });
}
