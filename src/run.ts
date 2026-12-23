import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { launches, type Release } from "./limiter.js";
import { appendLog } from "./log.js";
import { BOOT_FILE, BOOT_SOURCE } from "./node-args.js";
import { E2BProvider } from "./providers/e2b.js";
import { LocalUnsafeProvider } from "./providers/local-unsafe.js";
import { NonoProvider } from "./providers/nono.js";
import { registerProcess, type ProcessHandle } from "./registry.js";
import { TempDirs } from "./temp-dirs.js";
import { classify, validateOptions } from "./validate.js";
import type { ExecutionOutcome, RunTelemetry, ProviderName, ResolvedLimits, RunOptions, RunResult, SandboxProvider } from "./types.js";

export { DEFAULT_LIMITS } from "./validate.js";

export const defaultLogDir = () => join(homedir(), ".ai-code-runner", "logs");

function providerFor(name: ProviderName): SandboxProvider {
  switch (name) {
    case "nono":
      return new NonoProvider();
    case "e2b":
      return new E2BProvider();
    case "local-unsafe":
      return new LocalUnsafeProvider();
    default:
      throw new TypeError(`proveedor desconocido: ${String(name)}`);
  }
}

function validate(opts: RunOptions): ResolvedLimits {
  const limits = validateOptions(opts);
  providerFor(opts.provider);
  return limits;
}

/**
 * Ejecuta código o tests no confiables en el proveedor indicado y deja
 * registro de cada ejecución en un log append-only con cadena de hashes.
 * Un timeout, un límite o un fallo del sandbox nunca se reporta como "ok".
 */
export async function run(opts: RunOptions): Promise<RunResult> {
  return (await runInternal(opts)).result;
}

/** Un proceso caliente prestado por un pool para una sola ejecución. */
export interface WarmLease {
  /** Directorio de trabajo del proceso; el runner escribe ahí los archivos del usuario. */
  readonly workdir: string;
  /** Da la orden de cargar `entry` y aplica los límites desde ese momento. */
  start(entry: "main.js" | "main.ts", limits: ResolvedLimits): Promise<ExecutionOutcome>;
  /** Termina el proceso y borra lo que creó. Se llama siempre, una vez. */
  release(): Promise<void>;
}

/** Devuelve un proceso caliente compatible con la ejecución, o undefined para ir en frío. */
export type AcquireWarm = (req: { mode: "code" | "test"; limits: ResolvedLimits; env: Record<string, string>; logId: string }) => WarmLease | undefined;

/** Uso interno (pool): como run(), pero puede usar un proceso caliente. */
export async function runInternal(opts: RunOptions, acquire?: AcquireWarm): Promise<{ result: RunResult; warm: boolean }> {
  const t0 = performance.now();
  const limits = validate(opts);
  const language = opts.language ?? "js";
  const logId = randomUUID();
  const logFile = join(opts.logDir ?? defaultLogDir(), "runs.jsonl");
  const warnings: string[] = [];
  if (opts.layers?.nodePermission === false) warnings.push("capa node --permission desactivada (solo para tests de defensa en profundidad)");
  if (opts.provider === "local-unsafe") {
    const msg = "local-unsafe NO aísla el código del sistema: úsalo solo en desarrollo.";
    warnings.push(msg);
    process.emitWarning(msg, { code: "AICR_UNSAFE_PROVIDER" });
  }

  // Primero los archivos extra; los del runner van después para que nada los pise.
  const userFiles: Record<string, string> = { ...opts.files };
  let mode: "code" | "test";
  let entryFiles: string[];
  if (opts.testFiles) {
    mode = "test";
    entryFiles = Object.keys(opts.testFiles);
    Object.assign(userFiles, opts.testFiles);
  } else {
    mode = "code";
    const entry = language === "ts" ? "main.ts" : "main.js";
    entryFiles = [entry];
    userFiles[entry] = opts.code ?? "";
  }
  const files: Record<string, string> = { ...userFiles, [BOOT_FILE]: BOOT_SOURCE };
  const env = opts.env ?? {};
  const writeAll = (dir: string, set: Record<string, string>) =>
    Promise.all(Object.entries(set).map(([name, content]) => writeFile(join(dir, name), content, { mode: 0o600 })));

  const started = Date.now();
  let outcome: ExecutionOutcome | undefined;
  let warm = false;
  let queueMs = 0;
  let tSandbox!: number;
  let tSandboxEnd!: number;
  let tCleanupEnd!: number;

  const lease = acquire?.({ mode, limits, env, logId });
  if (lease) {
    try {
      // El proceso ya tiene el archivo de arranque cargado: solo faltan los del usuario.
      await writeAll(lease.workdir, userFiles);
      tSandbox = performance.now();
      outcome = await lease.start(entryFiles[0] as "main.js" | "main.ts", limits);
      tSandboxEnd = performance.now();
    } finally {
      await lease.release();
      tCleanupEnd = performance.now();
    }
    // Si el código no llegó a empezar (el proceso murió antes), se ejecuta en frío:
    // sin la marca de arranque, nada del usuario corrió todavía.
    if (outcome.sandboxFailed && outcome.codeStartedAt === undefined) outcome = undefined;
    else warm = true;
  }

  if (!outcome) {
    const dirs = new TempDirs();
    let handle: ProcessHandle | undefined;
    let slot: Release | undefined;
    try {
      const workdir = await dirs.create("aicr-work-");
      await writeAll(workdir, files);
      if (opts.provider !== "e2b") {
        const tQueue = performance.now();
        slot = await launches.acquire("run");
        queueMs = performance.now() - tQueue;
      }
      tSandbox = performance.now();
      outcome = await providerFor(opts.provider).execute({
        workdir, mode, entryFiles, files, env, limits, nodePermission: opts.layers?.nodePermission ?? true, newDir: dirs.create,
        onSpawn: (proc) => {
          const h = registerProcess(proc.pid, { provider: opts.provider, warm: false, logId });
          proc.onStart = () => {
            slot?.();
            h.update("running");
          };
          handle = h;
        },
      });
      tSandboxEnd = performance.now();
    } finally {
      slot?.();
      handle?.remove();
      await dirs.remove();
      tCleanupEnd = performance.now();
    }
  }
  // Esperar turno no es ejecutar: con muchas ejecuciones a la vez distorsionaría la duración.
  const durationMs = Math.max(0, Math.round(Date.now() - started - queueMs));
  const { status, limitHit } = classify(outcome);
  if (outcome.sandboxError) warnings.push(outcome.sandboxError);

  appendLog(logFile, {
    logId,
    at: new Date(started).toISOString(),
    provider: opts.provider,
    mode,
    language,
    limits,
    status,
    limitHit,
    exitCode: outcome.exitCode,
    durationMs,
    files: entryFiles,
    ...(warm ? { warm: true } : {}),
  });
  const tLogEnd = performance.now();

  if (opts.onTelemetry) {
    const telemetry = buildTelemetry({ logId, started, opts, mode, language, status, limitHit, outcome, entryFiles, limits, warm, queueMs,
      t0, tSandbox, tSandboxEnd, tCleanupEnd, tLogEnd });
    emitTelemetry(opts.onTelemetry, telemetry, warnings);
  }

  return {
    warm,
    result: {
      status,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      durationMs,
      limitHit,
      logId,
      provider: opts.provider,
      warnings,
    },
  };
}

const ms = (a: number, b: number) => Math.max(0, Math.round((b - a) * 1000) / 1000);

interface TelemetryInput {
  logId: string;
  started: number;
  opts: RunOptions;
  mode: "code" | "test";
  language: RunTelemetry["language"];
  status: RunTelemetry["status"];
  limitHit: RunTelemetry["limitHit"];
  outcome: ExecutionOutcome;
  entryFiles: string[];
  limits: ResolvedLimits;
  warm: boolean;
  queueMs: number;
  t0: number;
  tSandbox: number;
  tSandboxEnd: number;
  tCleanupEnd: number;
  tLogEnd: number;
}

// Solo metadatos: nada de lo que el código no confiable controla como texto
// (salida, nombres de archivo, entorno) entra en la telemetría.
function buildTelemetry(i: TelemetryInput): RunTelemetry {
  const { outcome: o } = i;
  const began = o.codeStartedAt !== undefined && o.spawnedAt !== undefined;
  return Object.freeze({
    logId: i.logId,
    warm: i.warm,
    at: new Date(i.started).toISOString(),
    provider: i.opts.provider,
    mode: i.mode,
    language: i.language,
    status: i.status,
    limitHit: i.limitHit,
    exitCode: o.exitCode,
    stdoutBytes: Buffer.byteLength(o.stdout),
    stderrBytes: Buffer.byteLength(o.stderr),
    fileCount: i.entryFiles.length + Object.keys(i.opts.files ?? {}).length,
    limits: Object.freeze({ ...i.limits }),
    phases: Object.freeze({
      prepareMs: ms(i.t0 + i.queueMs, i.tSandbox),
      queueMs: ms(0, i.queueMs),
      bootMs: began ? ms(o.spawnedAt!, o.codeStartedAt!) : null,
      executeMs: began ? ms(o.codeStartedAt!, o.endedAt ?? i.tSandboxEnd) : null,
      sandboxMs: ms(i.tSandbox, i.tSandboxEnd),
      cleanupMs: ms(i.tSandboxEnd, i.tCleanupEnd),
      logMs: ms(i.tCleanupEnd, i.tLogEnd),
      totalMs: ms(i.t0, performance.now()),
    }),
  });
}

function emitTelemetry(cb: NonNullable<RunOptions["onTelemetry"]>, t: RunTelemetry, warnings: string[]) {
  const warn = (e: unknown) => warnings.push(`onTelemetry falló (telemetría descartada): ${e instanceof Error ? e.message : String(e)}`);
  try {
    const r = cb(t);
    if (r && typeof (r as Promise<void>).then === "function") (r as Promise<void>).then(undefined, () => {});
  } catch (e) {
    warn(e);
  }
}
