import { spawn } from "node:child_process";
import type { ExecutionOutcome } from "./types.js";

/**
 * Marca que el preload escribe en stderr apenas el código empieza a correr.
 * Si no aparece, el sandbox no llegó a ejecutar el código (sandbox_error).
 */
export const START_MARKER = "\u0000AICR_STARTED\u0000";

export interface SpawnLimitedOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
}

/**
 * Lanza un proceso en su propio grupo, con límite de tiempo y de salida.
 * Al pasar un límite mata el grupo completo con SIGKILL.
 */
export function spawnLimited(opts: SpawnLimitedOptions): Promise<ExecutionOutcome> {
  return new Promise((resolve) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // El grupo ya terminó.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);

    const collect = (sink: Buffer[]) => (chunk: Buffer) => {
      if (outputExceeded) return;
      bytes += chunk.length;
      if (bytes > opts.maxOutputBytes) {
        outputExceeded = true;
        killGroup();
        return;
      }
      sink.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));

    const finish = (outcome: Partial<ExecutionOutcome> & { exitCode: number | null; signal: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const rawErr = Buffer.concat(err).toString("utf8");
      const started = rawErr.includes(START_MARKER);
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: rawErr.replace(START_MARKER, ""),
        timedOut,
        outputExceeded,
        sandboxFailed: !started && !timedOut && !outputExceeded,
        ...outcome,
      });
    };

    child.on("error", (e) => finish({ exitCode: null, signal: null, sandboxFailed: true, sandboxError: e.message }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}
