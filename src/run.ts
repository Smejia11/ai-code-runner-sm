import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { appendLog } from "./log.js";
import { BOOT_FILE, BOOT_SOURCE } from "./node-args.js";
import { E2BProvider } from "./providers/e2b.js";
import { LocalUnsafeProvider } from "./providers/local-unsafe.js";
import { NonoProvider } from "./providers/nono.js";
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
  const files: Record<string, string> = { ...opts.files, [BOOT_FILE]: BOOT_SOURCE };
  let mode: "code" | "test";
  let entryFiles: string[];
  if (opts.testFiles) {
    mode = "test";
    entryFiles = Object.keys(opts.testFiles);
    Object.assign(files, opts.testFiles);
  } else {
    mode = "code";
    const entry = language === "ts" ? "main.ts" : "main.js";
    entryFiles = [entry];
    files[entry] = opts.code ?? "";
  }

  const workdir = mkdtempSync(join(tmpdir(), "aicr-work-"));
  const started = Date.now();
  let outcome: ExecutionOutcome;
  let tSandbox!: number;
  let tSandboxEnd!: number;
  let tCleanupEnd: number;
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(workdir, name), content, { mode: 0o600 });
    tSandbox = performance.now();
    outcome = await providerFor(opts.provider).execute({ workdir, mode, entryFiles, files, env: opts.env ?? {}, limits, nodePermission: opts.layers?.nodePermission ?? true });
    tSandboxEnd = performance.now();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
    tCleanupEnd = performance.now();
  }
  const durationMs = Date.now() - started;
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
  });
  const tLogEnd = performance.now();

  if (opts.onTelemetry) {
    const telemetry = buildTelemetry({ logId, started, opts, mode, language, status, limitHit, outcome, entryFiles, limits,
      t0, tSandbox, tSandboxEnd, tCleanupEnd, tLogEnd });
    emitTelemetry(opts.onTelemetry, telemetry, warnings);
  }

  return {
    status,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    exitCode: outcome.exitCode,
    durationMs,
    limitHit,
    logId,
    provider: opts.provider,
    warnings,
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
      prepareMs: ms(i.t0, i.tSandbox),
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
