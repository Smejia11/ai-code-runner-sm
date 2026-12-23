import { availableParallelism } from "node:os";

/** Libera el turno. Llamarla más de una vez no tiene efecto. */
export type Release = () => void;

interface Waiter {
  resolve(release: Release | undefined): void;
}

/** Plazo tras el que un arranque que no avisa pierde su turno, para no bloquear la cola. */
const STALL_MS = 10_000;

/**
 * Cola de arranques de sandbox. Arrancar cuesta sobre todo CPU, y `spawn` bloquea el event
 * loop: lanzar muchos a la vez no termina antes y congela al host. Limita los procesos que
 * están arrancando, no los que ya ejecutan código, así que una ejecución larga no retiene
 * a las demás. Concede un turno por vuelta del event loop.
 */
export class LaunchLimiter {
  private readonly runs: Waiter[] = [];
  private readonly refills: Waiter[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private active = 0;
  private tick: NodeJS.Immediate | undefined;

  constructor(private readonly max: number, private readonly stallMs = STALL_MS) {
    if (!Number.isSafeInteger(max) || max < 1) throw new TypeError("el máximo de arranques debe ser un entero positivo");
  }

  /** "run" (alguien espera el resultado) pasa antes que "refill" (reposición de un pool). */
  acquire(priority: "run" | "refill"): Promise<Release>;
  /** Con `signal`, resuelve undefined si se cancela mientras espera. */
  acquire(priority: "run" | "refill", signal: AbortSignal): Promise<Release | undefined>;
  acquire(priority: "run" | "refill", signal?: AbortSignal): Promise<Release | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const queue = priority === "run" ? this.runs : this.refills;
      const onAbort = () => {
        queue.splice(queue.indexOf(waiter), 1);
        resolve(undefined);
        this.schedule();
      };
      const waiter: Waiter = {
        resolve: (release) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(release);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.active < this.max && this.runs.length + this.refills.length > 0) this.tick ??= setImmediate(() => this.grant());
    // Una ejecución en cola mantiene vivo al host; la reposición del pool, no.
    const keep = this.runs.length > 0;
    for (const h of [this.tick, ...this.timers]) {
      if (keep) h?.ref();
      else h?.unref();
    }
  }

  private grant(): void {
    this.tick = undefined;
    const waiter = this.runs.shift() ?? this.refills.shift();
    if (!waiter) return;
    this.active++;
    const release = () => {
      if (!this.timers.delete(timer)) return;
      clearTimeout(timer);
      this.active--;
      this.schedule();
    };
    const timer = setTimeout(release, this.stallMs);
    this.timers.add(timer);
    waiter.resolve(release);
    this.schedule();
  }
}

/** Compartida por todas las ejecuciones y pools locales del programa: un arranque por CPU. */
export const launches = new LaunchLimiter(availableParallelism());
