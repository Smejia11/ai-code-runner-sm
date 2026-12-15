import { basename } from "node:path";
import type { ExecutionOutcome, LimitHit, Limits, ResolvedLimits, RunOptions, RunStatus } from "./types.js";

/**
 * Nombres de archivo de test permitidos: sin rutas, con extensión de test.
 * El primer carácter es alfanumérico o "_": un nombre que empieza con "-"
 * llegaría a `node` como si fuera una opción (hallazgo del fuzzing).
 */
export const TEST_FILE = /^\w[\w.-]*\.test\.(?:mjs|cjs|js|ts|mts|cts)$/;

export const DEFAULT_LIMITS: ResolvedLimits = {
  timeoutMs: 10_000,
  memoryMb: 256,
  maxOutputBytes: 1024 * 1024,
};

/**
 * Rango permitido de cada límite, inclusive.
 * - timeoutMs: hasta 2^31 - 1, el máximo de setTimeout (por encima dispara a 1 ms).
 * - maxOutputBytes: hasta 256 MiB, por debajo del largo máximo de un string en V8.
 */
export const LIMIT_BOUNDS = {
  timeoutMs: [1, 2_147_483_647],
  memoryMb: [16, 1_048_576],
  maxOutputBytes: [1, 268_435_456],
} as const satisfies Record<keyof ResolvedLimits, readonly [number, number]>;

/**
 * Completa los límites con los valores por defecto y rechaza cualquier valor
 * que no sea un entero dentro de su rango. Sin esto, NaN, Infinity o 0
 * desactivaban o rompían un límite en silencio (hallazgos del fuzzing).
 */
export function resolveLimits(limits: Limits = {}): ResolvedLimits {
  if (limits === null || typeof limits !== "object") throw new TypeError("limits debe ser un objeto");
  const resolved = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(LIMIT_BOUNDS) as (keyof ResolvedLimits)[]) {
    const value: unknown = limits[key];
    if (value === undefined) continue;
    const [min, max] = LIMIT_BOUNDS[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`limits.${key} debe ser un entero entre ${min} y ${max} (recibido: ${String(value)})`);
    }
    resolved[key] = value;
  }
  return resolved;
}

/** Convierte "5s", "500ms" o "10" (segundos) a milisegundos. */
export function parseDuration(value: string): number {
  const m = /^(\d+)(ms|s)?$/.exec(value.trim());
  if (!m) throw new TypeError(`duración inválida: ${value}`);
  const n = Number(m[1]);
  const ms = m[2] === "ms" ? n : n * 1000;
  if (!Number.isSafeInteger(ms)) throw new TypeError(`duración fuera de rango: ${value}`);
  return ms;
}

/**
 * Valida la forma de las opciones antes de tocar el disco o lanzar procesos
 * y devuelve los límites resueltos. No comprueba el proveedor: eso lo hace
 * `run()` al instanciarlo.
 */
export function validateOptions(opts: RunOptions): ResolvedLimits {
  const hasCode = typeof opts.code === "string";
  const hasTests = opts.testFiles !== undefined;
  if (hasCode === hasTests) throw new TypeError("indica exactamente uno: code o testFiles");
  if (hasTests) {
    const names = Object.keys(opts.testFiles ?? {});
    if (names.length === 0) throw new TypeError("testFiles está vacío");
    for (const n of names) {
      if (basename(n) !== n || !TEST_FILE.test(n)) {
        throw new TypeError(`nombre de archivo de test inválido: ${n} (usa algo como "suma.test.mjs", sin rutas)`);
      }
    }
  }
  if (opts.provider === "local-unsafe" && opts.allowUnsafe !== true) {
    throw new Error("local-unsafe NO aísla el código: pásalo solo en desarrollo y con allowUnsafe: true");
  }
  return resolveLimits(opts.limits);
}

/**
 * Traduce lo que pasó en el proceso a un estado. Un timeout, un límite
 * o un fallo del sandbox nunca se reporta como "ok".
 */
export function classify(o: ExecutionOutcome): { status: RunStatus; limitHit: LimitHit } {
  if (o.timedOut) return { status: "timeout", limitHit: "time" };
  if (o.outputExceeded) return { status: "resource_limit", limitHit: "output" };
  if (/heap out of memory|Allocation failed/i.test(o.stderr)) return { status: "resource_limit", limitHit: "memory" };
  if (o.sandboxFailed) return { status: "sandbox_error", limitHit: null };
  if (o.exitCode === 0) return { status: "ok", limitHit: null };
  return { status: "failed", limitHit: null };
}

