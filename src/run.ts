import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { appendLog } from "./log.js";
import { BOOT_FILE, BOOT_SOURCE } from "./node-args.js";
import { E2BProvider } from "./providers/e2b.js";
import { LocalUnsafeProvider } from "./providers/local-unsafe.js";
import { NonoProvider } from "./providers/nono.js";
import type { ExecutionOutcome, LimitHit, ProviderName, ResolvedLimits, RunOptions, RunResult, RunStatus, SandboxProvider } from "./types.js";

export const DEFAULT_LIMITS: ResolvedLimits = {
  timeoutMs: 10_000,
  memoryMb: 256,
  maxOutputBytes: 1024 * 1024,
};

export const defaultLogDir = () => join(homedir(), ".ai-code-runner", "logs");

const TEST_FILE = /^[\w.-]+\.test\.(?:mjs|cjs|js|ts|mts|cts)$/;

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

function validate(opts: RunOptions) {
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
  providerFor(opts.provider);
}

function classify(o: ExecutionOutcome): { status: RunStatus; limitHit: LimitHit } {
  if (o.timedOut) return { status: "timeout", limitHit: "time" };
  if (o.outputExceeded) return { status: "resource_limit", limitHit: "output" };
  if (/heap out of memory|Allocation failed/i.test(o.stderr)) return { status: "resource_limit", limitHit: "memory" };
  if (o.sandboxFailed) return { status: "sandbox_error", limitHit: null };
  if (o.exitCode === 0) return { status: "ok", limitHit: null };
  return { status: "failed", limitHit: null };
}

/**
 * Ejecuta código o tests no confiables en el proveedor indicado y deja
 * registro de cada ejecución en un log append-only con cadena de hashes.
 * Un timeout, un límite o un fallo del sandbox nunca se reporta como "ok".
 */
export async function run(opts: RunOptions): Promise<RunResult> {
  validate(opts);
  const limits: ResolvedLimits = { ...DEFAULT_LIMITS, ...opts.limits };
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

  const files: Record<string, string> = { [BOOT_FILE]: BOOT_SOURCE };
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
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(workdir, name), content, { mode: 0o600 });
    outcome = await providerFor(opts.provider).execute({ workdir, mode, entryFiles, files, env: opts.env ?? {}, limits, nodePermission: opts.layers?.nodePermission ?? true });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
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
