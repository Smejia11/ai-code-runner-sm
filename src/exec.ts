import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import type { ExecutionOutcome, SpawnedProcess } from "./types.js";

/**
 * Marca que el preload escribe en stderr apenas el código empieza a correr.
 * Si no aparece, el sandbox no llegó a ejecutar el código (sandbox_error).
 */
export const START_MARKER = "\u0000AICR_STARTED\u0000";

/**
 * Marca que escribe un proceso caliente del pool cuando terminó de arrancar y
 * espera la orden del host. Antes de ella no existe código no confiable.
 */
export const READY_MARKER = "\u0000AICR_READY\u0000";

/**
 * La escribe el archivo de arranque, antes de cualquier código no confiable, si nono no pudo
 * crear su archivo de estado. Seguir haría que nono borrara /dev/null al terminar (como root).
 */
export const NO_STATE_MARKER = "\u0000AICR_NOSTATE\u0000";

/** Salida máxima aceptada de un proceso caliente antes de recibir la orden. */
const MAX_PRE_START_BYTES = 64 * 1024;

export interface SpawnLimitedOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  onSpawn?: ((proc: SpawnedProcess) => void) | undefined;
}

export interface LaunchOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** "pipe" para un proceso caliente, que recibe la orden por stdin. */
  stdin: "ignore" | "pipe";
}

type Unrefable = { ref?: () => void; unref?: () => void };

/**
 * Un proceso lanzado en su propio grupo. La salida se recoge desde el inicio,
 * pero el límite de tiempo empieza con `supervise()`: así un proceso caliente
 * puede esperar sin consumir el tiempo de la ejecución que lo use.
 */
export class LaunchedProcess implements SpawnedProcess {
  readonly child: ChildProcess;
  readonly spawnedAt = performance.now();
  readyAt: number | undefined;
  /** El proceso terminó (o no llegó a lanzarse). */
  exited = false;
  onReady: (() => void) | undefined;
  onExit: (() => void) | undefined;
  onStart: (() => void) | undefined;

  private out: Buffer[] = [];
  private err: Buffer[] = [];
  private bytes = 0;
  private limit = MAX_PRE_START_BYTES;
  private supervising = false;
  private errTail = "";
  private codeStartedAt: number | undefined;
  private exitInfo: { exitCode: number | null; signal: string | null; sandboxError?: string } | undefined;
  private settle: (() => void) | undefined;
  private outputExceeded = false;
  private noState = false;
  private markClosed!: () => void;
  /** Resuelve cuando el proceso terminó y ya no puede escribir nada. */
  readonly closed = new Promise<void>((r) => (this.markClosed = r));

  constructor(opts: LaunchOptions) {
    this.child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: [opts.stdin, "pipe", "pipe"],
    });
    const stdout = this.child.stdout as Readable;
    const stderr = this.child.stderr as Readable;
    stdout.on("data", (c: Buffer) => this.collect(this.out, c));
    stderr.on("data", (c: Buffer) => {
      this.collect(this.err, c);
      // Solo para telemetría y el estado del pool: momento en que aparece cada marca.
      // La de arranque la escribe el runner antes que el código; una falsa posterior no la adelanta.
      if (this.codeStartedAt !== undefined) return;
      this.errTail = (this.errTail + c.toString("latin1")).slice(-64);
      if (this.errTail.includes(NO_STATE_MARKER)) {
        this.noState = true;
        this.killGroup();
        return;
      }
      if (this.readyAt === undefined && this.errTail.includes(READY_MARKER)) {
        this.readyAt = performance.now();
        this.onReady?.();
      }
      if (this.supervising && this.errTail.includes(START_MARKER)) {
        this.codeStartedAt = performance.now();
        this.onStart?.();
      }
    });
    // stdin puede cerrarse antes de escribir si el proceso murió: no es un error del host.
    this.child.stdin?.on("error", () => {});
    this.child.on("error", (e) => this.finish({ exitCode: null, signal: null, sandboxError: e.message }));
    this.child.on("close", (code, signal) => this.finish({ exitCode: code, signal }));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Deja de mantener vivo el event loop del host mientras espera (proceso caliente). */
  unref(): void {
    this.child.unref();
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr] as Unrefable[]) s?.unref?.();
  }

  /** Vuelve a mantener vivo el event loop hasta que termine. */
  ref(): void {
    this.child.ref();
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr] as Unrefable[]) s?.ref?.();
  }

  killGroup(): void {
    if (this.child.pid === undefined) return;
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch {
      // El grupo ya terminó.
    }
  }

  private collect(sink: Buffer[], chunk: Buffer): void {
    if (this.outputExceeded) return;
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      this.outputExceeded = true;
      this.killGroup();
      return;
    }
    sink.push(chunk);
  }

  private finish(info: { exitCode: number | null; signal: string | null; sandboxError?: string }): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    this.exited = true;
    this.markClosed();
    if (this.noState) info.sandboxError = "nono no pudo escribir su archivo de estado (¿disco lleno?): no se ejecutó el código";
    this.onExit?.();
    this.settle?.();
  }

  /**
   * Aplica los límites de la ejecución y, si se indica, envía la orden por stdin.
   * Resuelve cuando el proceso termina. Solo puede llamarse una vez.
   */
  supervise(opts: { timeoutMs: number; maxOutputBytes: number }, message?: string): Promise<ExecutionOutcome> {
    if (this.supervising) throw new Error("supervise() solo puede llamarse una vez");
    this.supervising = true;
    const startedAt = performance.now();
    this.ref();
    // Lo que el proceso escribió antes de la orden, sin la marca de listo, cuenta
    // para el límite de salida como en una ejecución en frío.
    const preErr = Buffer.from(Buffer.concat(this.err).toString("latin1").replace(READY_MARKER, ""), "latin1");
    this.err = [preErr];
    this.bytes = preErr.length + this.out.reduce((n, b) => n + b.length, 0);
    this.limit = opts.maxOutputBytes;
    if (!this.exitInfo && this.bytes > this.limit) {
      this.outputExceeded = true;
      this.killGroup();
    }
    if (message !== undefined && this.child.stdin && !this.exitInfo) {
      this.child.stdin.end(message);
    }
    return new Promise((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.killGroup();
      }, opts.timeoutMs);
      const done = () => {
        clearTimeout(timer);
        const info = this.exitInfo as NonNullable<typeof this.exitInfo>;
        const rawErr = Buffer.concat(this.err).toString("utf8");
        const started = rawErr.includes(START_MARKER);
        const failedToStart = !started && !timedOut && !this.outputExceeded;
        resolve({
          stdout: Buffer.concat(this.out).toString("utf8"),
          stderr: rawErr.replace(START_MARKER, "").replace(NO_STATE_MARKER, ""),
          timedOut,
          outputExceeded: this.outputExceeded,
          sandboxFailed: failedToStart || info.sandboxError !== undefined,
          spawnedAt: startedAt,
          ...(started && this.codeStartedAt !== undefined ? { codeStartedAt: this.codeStartedAt } : {}),
          endedAt: performance.now(),
          exitCode: info.exitCode,
          signal: info.signal,
          ...(info.sandboxError !== undefined ? { sandboxError: info.sandboxError } : {}),
        });
      };
      if (this.exitInfo) done();
      else this.settle = done;
    });
  }
}

/**
 * Lanza un proceso en su propio grupo, con límite de tiempo y de salida.
 * Al pasar un límite mata el grupo completo con SIGKILL.
 */
export function spawnLimited(opts: SpawnLimitedOptions): Promise<ExecutionOutcome> {
  const p = new LaunchedProcess({ ...opts, stdin: "ignore" });
  opts.onSpawn?.(p);
  return p.supervise(opts);
}

