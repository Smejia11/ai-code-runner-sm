import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LaunchedProcess } from "./exec.js";
import { launches, type Release } from "./limiter.js";
import { BOOT_FILE, BOOT_SOURCE, WARM_FILE, WARM_SOURCE, buildWarmNodeArgs } from "./node-args.js";
import { LocalUnsafeProvider } from "./providers/local-unsafe.js";
import { NonoProvider } from "./providers/nono.js";
import { registerProcess, type ProcessHandle } from "./registry.js";
import { runInternal, type AcquireWarm, type WarmLease } from "./run.js";
import { TempDirs } from "./temp-dirs.js";
import type { Pool, PoolOptions, PoolRunOptions, PoolStats, RunResult, SandboxProvider } from "./types.js";
import { DEFAULT_LIMITS, resolveLimits } from "./validate.js";

/** Rango de `size`, inclusive. Cada proceso en espera ocupa memoria del host (ver bench/POOL.md). */
export const POOL_SIZE_BOUNDS = [1, 32] as const;
/** Rango de `idleMs`, inclusive. */
export const POOL_IDLE_BOUNDS = [1000, 2_147_483_647] as const;
/** Fallos de arranque seguidos (antes de avisar que está listo) que dejan el pool degradado. */
const MAX_START_FAILURES = 3;

interface ResolvedPoolOptions {
  provider: "nono" | "local-unsafe";
  allowUnsafe: boolean;
  size: number;
  idleMs: number;
  memoryMb: number;
  env: Record<string, string>;
  nodePermission: boolean;
}

function intIn(name: string, value: unknown, [min, max]: readonly [number, number], fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} debe ser un entero entre ${min} y ${max} (recibido: ${String(value)})`);
  }
  return value;
}

function validateEnv(env: unknown): Record<string, string> {
  if (env === undefined) return {};
  if (env === null || typeof env !== "object" || Array.isArray(env)) throw new TypeError("env debe ser un objeto nombre → valor");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") throw new TypeError(`env.${k} debe ser un string`);
    out[k] = v;
  }
  return out;
}

function validatePoolOptions(o: PoolOptions): ResolvedPoolOptions {
  if (o === null || typeof o !== "object") throw new TypeError("createPool necesita un objeto de opciones");
  if (o.provider !== "nono" && o.provider !== "local-unsafe") {
    throw new TypeError(`el pool solo admite los proveedores "nono" y "local-unsafe" (recibido: ${String(o.provider)})`);
  }
  if (o.provider === "local-unsafe" && o.allowUnsafe !== true) {
    throw new Error("local-unsafe NO aísla el código: pásalo solo en desarrollo y con allowUnsafe: true");
  }
  if (o.layers !== undefined && (o.layers === null || typeof o.layers !== "object")) throw new TypeError("layers debe ser un objeto");
  const np: unknown = o.layers?.nodePermission;
  if (np !== undefined && typeof np !== "boolean") throw new TypeError("layers.nodePermission debe ser boolean");
  return {
    provider: o.provider,
    allowUnsafe: o.allowUnsafe === true,
    size: intIn("size", o.size, POOL_SIZE_BOUNDS, 2),
    idleMs: intIn("idleMs", o.idleMs, POOL_IDLE_BOUNDS, 60_000),
    memoryMb: resolveLimits(o.memoryMb === undefined ? {} : { memoryMb: o.memoryMb }).memoryMb,
    env: validateEnv(o.env),
    nodePermission: np ?? true,
  };
}

const sameEnv = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
};

type State = "starting" | "idle" | "taken";

/** Un proceso caliente: un solo uso, su propio directorio de trabajo y su propio HOME. */
interface WarmProc {
  state: State;
  workdir: string;
  dirs: TempDirs;
  proc: LaunchedProcess;
  /** Anotación en el registro de `ai-runner ps`. */
  handle: ProcessHandle;
  disposed: Promise<void> | undefined;
}

class WarmPool implements Pool {
  private readonly o: ResolvedPoolOptions;
  private readonly provider: SandboxProvider & Required<Pick<SandboxProvider, "launchSpec">>;
  private readonly procs = new Set<WarmProc>();
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Directorios de este pool que aún existen, tengan o no proceso. */
  private readonly dirs = new Set<TempDirs>();
  private readonly background = new Set<Promise<void>>();
  /** Procesos que se están preparando o esperan turno para arrancar. */
  private preparing = 0;
  private readonly closing = new AbortController();
  private closed = false;
  private degraded = false;
  /** Sin actividad durante idleMs: no se reponen procesos hasta la siguiente ejecución. */
  private drained = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private startFailures = 0;
  private counters = { warmRuns: 0, coldRuns: 0, spawned: 0, spawnFailures: 0 };
  private readonly onHostExit = () => this.killAllSync();

  constructor(options: PoolOptions) {
    this.o = validatePoolOptions(options);
    this.provider = this.o.provider === "nono" ? new NonoProvider() : new LocalUnsafeProvider();
    // Si el host termina sin close(), no quedan procesos ni directorios. Si muere con
    // SIGKILL, los procesos calientes reciben EOF en stdin y terminan solos.
    process.on("exit", this.onHostExit);
    this.scheduleIdle();
    this.refill();
  }

  stats(): PoolStats {
    let idle = 0;
    let starting = this.preparing;
    for (const w of this.procs) {
      if (w.state === "idle") idle++;
      else if (w.state === "starting") starting++;
    }
    return { size: this.o.size, idle, starting, running: this.inFlight.size, ...this.counters, degraded: this.degraded, closed: this.closed };
  }

  async run(opts: PoolRunOptions): Promise<RunResult> {
    if (this.closed) throw new Error("el pool está cerrado");
    if (opts === null || typeof opts !== "object") throw new TypeError("run necesita un objeto de opciones");
    for (const key of ["provider", "allowUnsafe", "layers"]) {
      if (Object.hasOwn(opts, key)) throw new TypeError(`${key} es del pool: se fija en createPool`);
    }
    this.drained = false;
    this.scheduleIdle();
    this.refill();
    const full = {
      ...opts,
      provider: this.o.provider,
      ...(this.o.allowUnsafe ? { allowUnsafe: true } : {}),
      layers: { nodePermission: this.o.nodePermission },
      env: opts.env ?? this.o.env,
      // Por defecto, el heap del pool: así la ejecución puede ir en caliente.
      limits: { memoryMb: this.o.memoryMb, ...opts.limits },
    };
    const acquire: AcquireWarm = (req) => {
      if (req.mode !== "code" || req.limits.memoryMb !== this.o.memoryMb || !sameEnv(req.env, this.o.env)) return undefined;
      return this.take(req.logId);
    };
    const p = runInternal(full, acquire);
    this.inFlight.add(p);
    try {
      const { result, warm } = await p;
      if (warm) this.counters.warmRuns++;
      else this.counters.coldRuns++;
      return result;
    } finally {
      this.inFlight.delete(p);
      this.scheduleIdle();
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.closing.abort();
      clearTimeout(this.idleTimer);
      for (const w of [...this.procs]) if (w.state !== "taken") void this.dispose(w);
    }
    await Promise.allSettled([...this.inFlight]);
    await Promise.allSettled([...this.background]);
    process.off("exit", this.onHostExit);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** Presta un proceso: primero uno listo, si no, uno que todavía arranca. */
  private take(logId: string): WarmLease | undefined {
    let pick: WarmProc | undefined;
    for (const w of this.procs) {
      if (w.state === "idle" && !w.proc.exited) { pick = w; break; }
      if (!pick && w.state === "starting" && !w.proc.exited) pick = w;
    }
    if (!pick) return undefined;
    const w = pick;
    w.state = "taken";
    // Reponer en el siguiente tick: el arranque del reemplazo no retrasa esta ejecución.
    setImmediate(() => this.refill());
    return {
      workdir: w.workdir,
      start: (entry, limits) => {
        const outcome = w.proc.supervise(limits, `go ${entry}\n`);
        w.handle.update("running", logId);
        return outcome;
      },
      release: () => this.dispose(w),
    };
  }

  private refill(): void {
    if (!this.wantsProcs()) return;
    let ready = this.preparing;
    for (const w of this.procs) if (w.state !== "taken") ready++;
    for (; ready < this.o.size; ready++) {
      this.preparing++;
      void this.track(this.spawnOne().finally(() => this.preparing--));
    }
  }

  private wantsProcs(): boolean {
    return !this.closed && !this.degraded && !this.drained;
  }

  private async spawnOne(): Promise<void> {
    const dirs = new TempDirs();
    this.dirs.add(dirs);
    let slot: Release | undefined;
    let launched = false;
    try {
      const workdir = await dirs.create("aicr-warm-");
      await Promise.all([
        writeFile(join(workdir, BOOT_FILE), BOOT_SOURCE, { mode: 0o600 }),
        writeFile(join(workdir, WARM_FILE), WARM_SOURCE, { mode: 0o600 }),
      ]);
      const limits = { ...DEFAULT_LIMITS, memoryMb: this.o.memoryMb };
      const spec = await this.provider.launchSpec({
        workdir,
        env: this.o.env,
        nodeArgs: buildWarmNodeArgs(workdir, { limits, nodePermission: this.o.nodePermission }),
        newDir: dirs.create,
      });
      slot = await launches.acquire("refill", this.closing.signal);
      // El pool pudo cerrarse o vaciarse mientras esperaba turno.
      if (!slot || !this.wantsProcs()) return;
      const releaseSlot = slot;
      const proc = new LaunchedProcess({ ...spec, stdin: "pipe" });
      const handle = registerProcess(proc.pid, { provider: this.o.provider, warm: true });
      const w: WarmProc = { state: "starting", workdir, dirs, proc, handle, disposed: undefined };
      this.procs.add(w);
      launched = true;
      this.counters.spawned++;
      proc.unref();
      proc.onReady = () => {
        releaseSlot();
        if (w.state === "starting") {
          w.state = "idle";
          handle.update("idle");
        }
        this.startFailures = 0;
      };
      proc.onExit = () => {
        releaseSlot();
        if (w.state === "taken") return; // lo libera la ejecución que lo usa
        const neverReady = w.state === "starting";
        this.counters.spawnFailures++;
        void this.dispose(w);
        if (neverReady && ++this.startFailures >= MAX_START_FAILURES) this.degraded = true;
        else setImmediate(() => this.refill());
      };
    } catch {
      // No se pudo ni crear el directorio o lanzar el proceso: cuenta como fallo de arranque.
      this.counters.spawnFailures++;
      if (++this.startFailures >= MAX_START_FAILURES) this.degraded = true;
    } finally {
      if (!launched) {
        slot?.();
        await this.removeDirs(dirs);
      }
    }
  }

  /** Un solo uso: mata el grupo y borra directorio de trabajo y HOME temporal. */
  private dispose(w: WarmProc): Promise<void> {
    return (w.disposed ??= this.disposeOnce(w));
  }

  private disposeOnce(w: WarmProc): Promise<void> {
    this.procs.delete(w);
    w.proc.killGroup();
    w.handle.remove();
    // Borrar cuando ya terminó: matado a mitad del arranque, aún podría estar escribiendo.
    w.proc.ref();
    return this.track(w.proc.closed.then(() => this.removeDirs(w.dirs)));
  }

  /** Si el borrado falla, los directorios siguen anotados y se reintenta al salir el host. */
  private async removeDirs(dirs: TempDirs): Promise<void> {
    try {
      await dirs.remove();
      this.dirs.delete(dirs);
    } catch {
      // Se reintenta en killAllSync().
    }
  }

  /** Trabajo pendiente que close() espera. */
  private track(p: Promise<void>): Promise<void> {
    this.background.add(p);
    return p.finally(() => this.background.delete(p));
  }

  private killAllSync(): void {
    for (const w of this.procs) {
      w.proc.killGroup();
      w.handle.remove();
    }
    for (const d of this.dirs) d.removeSync();
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => {
      if (this.inFlight.size > 0) return this.scheduleIdle();
      this.drained = true;
      for (const w of [...this.procs]) if (w.state !== "taken") void this.dispose(w);
    }, this.o.idleMs);
    this.idleTimer.unref();
  }
}

/**
 * Crea un pool de procesos precalentados de un solo uso. Cada proceso arranca nono y
 * Node con las mismas capas que `run()` y espera la orden del host; al terminar la
 * ejecución se descarta. Lo que se fija al lanzar (proveedor, capas, `env`, `memoryMb`)
 * es común al pool: una ejecución con otra configuración, con `testFiles`, o sin
 * procesos libres, corre en frío como `run()`. Ver THREAT-MODEL.md.
 */
export function createPool(options: PoolOptions): Pool {
  return new WarmPool(options);
}
