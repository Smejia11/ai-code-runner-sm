import { randomUUID } from "node:crypto";
import { run, defaultLogDir } from "../run.js";
import type { RunOptions, RunResult } from "../types.js";
import { audit, auditFile, sha256 } from "./audit.js";
import { extractCode } from "./extract.js";
import { feedbackFromRun, sanitizeOutput } from "./feedback.js";
import { resolvePolicy } from "./policy.js";
import type { AgentFeedback, AgentTaskOptions, AgentTaskResult, AgentTurn, IterationRecord, ResolvedPolicy, TaskStatus } from "./types.js";

const MAX_INSTRUCTION_BYTES = 32 * 1024;
const MAX_LABEL = 100;
const AUDIT_EXCERPT_BYTES = 1024;

class AgentTimeout extends Error {}

const label = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`agent.${name} debe ser un string no vacío`);
  return sanitizeOutput(value, MAX_LABEL).text;
};

/** Reemplaza los valores de policy.env para que no lleguen ni al modelo ni al log. */
const redact = (text: string, env: Readonly<Record<string, string>>): string => {
  let out = text;
  for (const value of Object.values(env)) if (value.length >= 4) out = out.split(value).join("[redactado]");
  return out;
};

/** Espera al agente como mucho `ms`; si no responde, aborta y deja de esperar. */
async function callAgent(opts: AgentTaskOptions, turn: AgentTurn, ms: number): Promise<unknown> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AgentTimeout(`el agente no respondió en ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => opts.agent.generate(turn, controller.signal)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function runOptionsFor(policy: ResolvedPolicy, code: string, timeoutMs: number, logDir: string): RunOptions {
  const limits = { ...policy.limits, timeoutMs };
  const base = { provider: policy.provider, language: policy.language, limits, env: { ...policy.env }, logDir };
  if (policy.acceptanceTests) {
    return { ...base, testFiles: { ...policy.acceptanceTests }, files: { [solutionFileFor(policy)]: code } };
  }
  return { ...base, code };
}

const solutionFileFor = (policy: ResolvedPolicy) => (policy.language === "ts" ? "solution.ts" : "solution.mjs");

/**
 * Ciclo generación → ejecución → análisis → corrección.
 *
 * - El agente solo devuelve texto; el código se extrae y se ejecuta SIEMPRE con
 *   `run()` en el proveedor de la política (nono o e2b), nunca en este proceso.
 * - La política se valida y congela antes de empezar; nada de lo que responda
 *   el agente la cambia.
 * - Cada iteración queda en un log de auditoría con cadena de hashes; el log
 *   guarda el SHA-256 del código, no el código.
 */
export async function runAgentTask(opts: AgentTaskOptions): Promise<AgentTaskResult> {
  if (opts === null || typeof opts !== "object") throw new TypeError("opciones inválidas");
  if (typeof opts.instruction !== "string" || opts.instruction.trim() === "") throw new TypeError("instruction debe ser un string no vacío");
  if (Buffer.byteLength(opts.instruction, "utf8") > MAX_INSTRUCTION_BYTES) throw new TypeError(`instruction supera ${MAX_INSTRUCTION_BYTES} bytes`);
  if (!opts.agent || typeof opts.agent.generate !== "function") throw new TypeError("agent debe implementar generate()");
  if (opts.approve !== undefined && typeof opts.approve !== "function") throw new TypeError("approve debe ser una función");
  const agentProvider = label(opts.agent.provider, "provider");
  const model = label(opts.agent.model, "model");
  const policy = resolvePolicy(opts.policy);

  const logDir = opts.logDir ?? defaultLogDir();
  const file = auditFile(logDir);
  const taskId = randomUUID();
  const started = Date.now();
  const deadline = started + policy.maxTotalMs;
  const solutionFile = policy.acceptanceTests ? solutionFileFor(policy) : null;
  const iterations: IterationRecord[] = [];
  const seen = new Set<string>();
  let head = audit(file, "task_started", {
    taskId,
    agentProvider,
    model,
    sandboxProvider: policy.provider,
    language: policy.language,
    limits: policy.limits,
    maxIterations: policy.maxIterations,
    maxTotalMs: policy.maxTotalMs,
    instructionSha256: sha256(opts.instruction),
    acceptanceTests: policy.acceptanceTests ? Object.keys(policy.acceptanceTests) : [],
    envNames: Object.keys(policy.env),
  });

  let previous: AgentFeedback | undefined;
  let parentExecutionId: string | null = null;
  let finalCode: string | undefined;

  const finish = (status: TaskStatus): AgentTaskResult => {
    head = audit(file, "task_finished", { taskId, status, iterations: iterations.length, durationMs: Date.now() - started });
    return {
      taskId,
      status,
      iterations,
      ...(finalCode === undefined ? {} : { finalCode }),
      ...(previous === undefined ? {} : { lastFeedback: previous }),
      auditHead: head,
      auditFile: file,
    };
  };

  for (let iteration = 1; iteration <= policy.maxIterations; iteration++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish("timeout");

    // El agente recibe una copia congelada: no puede alterar el estado del orquestador.
    const turn: AgentTurn = Object.freeze({
      instruction: opts.instruction,
      iteration,
      language: policy.language,
      solutionFile,
      ...(previous === undefined ? {} : { previous: Object.freeze(structuredClone(previous)) }),
    });

    let reply: unknown;
    try {
      reply = await callAgent(opts, turn, Math.min(policy.agentTimeoutMs, remaining));
    } catch (err) {
      const message = sanitizeOutput(err instanceof Error ? `${err.name}: ${err.message}` : String(err), 300).text;
      head = audit(file, "agent_error", { taskId, iteration, agentProvider, model, error: message, timedOut: err instanceof AgentTimeout });
      return finish(Date.now() >= deadline ? "timeout" : "agent_error");
    }

    const extracted = typeof reply === "string" ? extractCode(reply, policy.maxCodeBytes) : { ok: false as const, reason: "la respuesta no es texto" };
    if (!extracted.ok) {
      const at = new Date().toISOString();
      head = audit(file, "invalid_response", { taskId, iteration, agentProvider, model, reason: extracted.reason, parentExecutionId });
      iterations.push({ taskId, executionId: null, parentExecutionId, iteration, codeSha256: null, status: "invalid_response", exitCode: null, limitHit: null, durationMs: 0, at });
      previous = { kind: "invalid_response", reason: extracted.reason };
      continue;
    }

    const code = extracted.code;
    const codeSha256 = sha256(code);
    if (seen.has(codeSha256)) return finish("no_progress");
    seen.add(codeSha256);

    if (opts.approve) {
      let approved: boolean;
      try {
        approved = (await opts.approve(code, { taskId, iteration, codeSha256 })) === true;
      } catch {
        approved = false;
      }
      if (!approved) {
        head = audit(file, "rejected", { taskId, iteration, codeSha256 });
        return finish("rejected");
      }
    }

    const timeoutMs = Math.max(1, Math.min(policy.limits.timeoutMs, deadline - Date.now()));
    let result: RunResult;
    try {
      result = await run(runOptionsFor(policy, code, timeoutMs, logDir));
    } catch (err) {
      const message = sanitizeOutput(err instanceof Error ? err.message : String(err), 300).text;
      head = audit(file, "iteration", { taskId, iteration, agentProvider, model, codeSha256, sandboxProvider: policy.provider, status: "sandbox_error", error: message, parentExecutionId });
      return finish("sandbox_error");
    }

    const safe = { ...result, stdout: redact(result.stdout, policy.env), stderr: redact(result.stderr, policy.env) };
    const record: IterationRecord = {
      taskId,
      executionId: result.logId,
      parentExecutionId,
      iteration,
      codeSha256,
      status: result.status,
      exitCode: result.exitCode,
      limitHit: result.limitHit,
      durationMs: result.durationMs,
      at: new Date().toISOString(),
    };
    iterations.push(record);
    head = audit(file, "iteration", {
      ...record,
      agentProvider,
      model,
      sandboxProvider: policy.provider,
      limits: { ...policy.limits, timeoutMs },
      stderrExcerpt: sanitizeOutput(safe.stderr, AUDIT_EXCERPT_BYTES).text,
      stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
    });
    previous = feedbackFromRun(safe, policy.maxFeedbackBytes);
    parentExecutionId = result.logId;

    if (result.status === "ok") {
      finalCode = code;
      return finish("succeeded");
    }
    if (result.status === "sandbox_error") return finish("sandbox_error");
  }
  return finish("max_iterations");
}
