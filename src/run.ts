import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { appendLog } from "./log.js";
import { BOOT_FILE, BOOT_SOURCE } from "./node-args.js";
import { E2BProvider } from "./providers/e2b.js";
import { LocalUnsafeProvider } from "./providers/local-unsafe.js";
import { NonoProvider } from "./providers/nono.js";
import { classify, validateOptions } from "./validate.js";
import type { ExecutionOutcome, ProviderName, ResolvedLimits, RunOptions, RunResult, SandboxProvider } from "./types.js";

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
