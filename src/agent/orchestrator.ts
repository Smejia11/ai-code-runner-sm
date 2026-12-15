import { randomUUID } from "node:crypto";
import { run, defaultLogDir } from "../run.js";
import type { RunOptions, RunResult } from "../types.js";
import { audit, auditFile, sha256 } from "./audit.js";
import { executeCapability } from "./capabilities/execute.js";
import { parseReply } from "./extract.js";
import { feedbackFromRun, sanitizeOutput } from "./feedback.js";
import { resolvePolicy } from "./policy.js";
import type {
  AgentFeedback,
  AgentTaskOptions,
  AgentTaskResult,
  AgentTurn,
  CapabilityCallRecord,
  CapabilityInfo,
  IterationRecord,
  ResolvedPolicy,
  TaskStatus,
} from "./types.js";

const MAX_INSTRUCTION_BYTES = 32 * 1024;
const MAX_LABEL = 100;
const AUDIT_EXCERPT_BYTES = 1024;
/** Tope de todos los resultados de capacidades que se entregan juntos al código. */
export const MAX_CAPABILITY_RESULTS_BYTES = 4 * 1024 * 1024;
/** Archivo con los resultados de capacidades, en el directorio de trabajo del código. */
export const CAPABILITY_RESULTS_FILE = "capability-results.json";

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

const solutionFileFor = (policy: ResolvedPolicy) => (policy.language === "ts" ? "solution.ts" : "solution.mjs");

function runOptionsFor(policy: ResolvedPolicy, code: string, timeoutMs: number, logDir: string, extraFiles: Record<string, string>): RunOptions {
  const limits = { ...policy.limits, timeoutMs };
  const base = { provider: policy.provider, language: policy.language, limits, env: { ...policy.env }, logDir };
  if (policy.acceptanceTests) {
    return { ...base, testFiles: { ...policy.acceptanceTests }, files: { ...extraFiles, [solutionFileFor(policy)]: code } };
  }
  return { ...base, code, ...(Object.keys(extraFiles).length > 0 ? { files: extraFiles } : {}) };
}

/**
 * Ciclo generación → ejecución → análisis → corrección, con capacidades.
 *
 * - El agente solo devuelve texto: un bloque de código o una petición de
 *   capacidad. El código se ejecuta SIEMPRE con `run()` en el proveedor de la
 *   política (nono o e2b); las capacidades corren aquí, validadas y auditadas.
 * - La política se valida y congela antes de empezar; nada de lo que responda
 *   el agente la cambia.
 * - Todo queda en un log de auditoría con cadena de hashes; el log guarda
 *   hashes del código, de la instrucción y de los argumentos y resultados.
 */
export async function runAgentTask(opts: AgentTaskOptions): Promise<AgentTaskResult> {
  if (opts === null || typeof opts !== "object") throw new TypeError("opciones inválidas");
  if (typeof opts.instruction !== "string" || opts.instruction.trim() === "") throw new TypeError("instruction debe ser un string no vacío");
  if (Buffer.byteLength(opts.instruction, "utf8") > MAX_INSTRUCTION_BYTES) throw new TypeError(`instruction supera ${MAX_INSTRUCTION_BYTES} bytes`);
  if (!opts.agent || typeof opts.agent.generate !== "function") throw new TypeError("agent debe implementar generate()");
  if (opts.approve !== undefined && typeof opts.approve !== "function") throw new TypeError("approve debe ser una función");
  if (opts.approveCapability !== undefined && typeof opts.approveCapability !== "function") throw new TypeError("approveCapability debe ser una función");
  const agentProvider = label(opts.agent.provider, "provider");
  const model = label(opts.agent.model, "model");
  const policy = resolvePolicy(opts.policy);

  const logDir = opts.logDir ?? defaultLogDir();
  const file = auditFile(logDir);
  const taskId = randomUUID();
  const started = Date.now();
  const deadline = started + policy.maxTotalMs;
  const solutionFile = policy.acceptanceTests ? solutionFileFor(policy) : null;
  const capabilityInfo: readonly CapabilityInfo[] = Object.freeze(
    policy.capabilities.map((c) => Object.freeze({ name: c.name, description: c.description, parameters: structuredClone(c.parameters) })),
  );
  const iterations: IterationRecord[] = [];
  const capabilityCalls: CapabilityCallRecord[] = [];
  const callsPerCapability = new Map<string, number>();
  const capabilityResults: { callId: string; name: string; result: unknown }[] = [];
  let capabilityResultsBytes = 0;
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
    capabilities: policy.capabilities.map((c) => ({ name: c.name, traits: c.traits, requiresApproval: c.requiresApproval, maxCalls: c.maxCalls })),
    maxCapabilityCalls: policy.maxCapabilityCalls,
    allowLethalTrifecta: policy.allowLethalTrifecta,
  });

  let previous: AgentFeedback | undefined;
  let parentExecutionId: string | null = null;
  let finalCode: string | undefined;
  let codeAttempts = 0;

  const finish = (status: TaskStatus): AgentTaskResult => {
    head = audit(file, "task_finished", {
      taskId,
      status,
      iterations: iterations.length,
      capabilityCalls: capabilityCalls.length,
      durationMs: Date.now() - started,
    });
    return {
      taskId,
      status,
      iterations,
      capabilityCalls,
      ...(finalCode === undefined ? {} : { finalCode }),
      ...(previous === undefined ? {} : { lastFeedback: previous }),
      auditHead: head,
      auditFile: file,
    };
  };

  // Cada turno consume intento de código o llamada a capacidad: el ciclo siempre termina.
  const maxTurns = policy.maxIterations + policy.maxCapabilityCalls;
  for (let turnNo = 1; turnNo <= maxTurns && codeAttempts < policy.maxIterations; turnNo++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish("timeout");

    // El agente recibe una copia congelada: no puede alterar el estado del orquestador.
    const turn: AgentTurn = Object.freeze({
      instruction: opts.instruction,
      iteration: codeAttempts + 1,
      turn: turnNo,
      language: policy.language,
      solutionFile,
      capabilities: capabilityInfo,
      capabilityCallsLeft: policy.maxCapabilityCalls - capabilityCalls.length,
      ...(previous === undefined ? {} : { previous: Object.freeze(structuredClone(previous)) }),
    });

    let reply: unknown;
    try {
      reply = await callAgent(opts, turn, Math.min(policy.agentTimeoutMs, remaining));
    } catch (err) {
      const message = sanitizeOutput(err instanceof Error ? `${err.name}: ${err.message}` : String(err), 300).text;
      head = audit(file, "agent_error", { taskId, iteration: codeAttempts + 1, turn: turnNo, agentProvider, model, error: message, timedOut: err instanceof AgentTimeout });
      return finish(Date.now() >= deadline ? "timeout" : "agent_error");
    }

    const parsed = parseReply(reply, policy.maxCodeBytes);

    if (parsed.kind === "invalid") {
      codeAttempts++;
      const at = new Date().toISOString();
      head = audit(file, "invalid_response", { taskId, iteration: codeAttempts, turn: turnNo, agentProvider, model, reason: parsed.reason, parentExecutionId });
      iterations.push({ taskId, executionId: null, parentExecutionId, iteration: codeAttempts, codeSha256: null, status: "invalid_response", exitCode: null, limitHit: null, durationMs: 0, at });
      previous = { kind: "invalid_response", reason: parsed.reason };
      continue;
    }

    if (parsed.kind === "capability") {
      const callId = `${taskId}:${capabilityCalls.length + 1}`;
      const capability = policy.capabilities.find((c) => c.name === parsed.name);
      const callStarted = Date.now();
      let outcome = await executeCapability({
        capability,
        requestedName: parsed.name,
        args: parsed.args,
        callsOfThisCapability: callsPerCapability.get(parsed.name) ?? 0,
        callsLeftInTask: policy.maxCapabilityCalls - capabilityCalls.length,
        timeoutMs: Math.max(1, Math.min(capability?.timeoutMs ?? 1, deadline - Date.now())),
        taskId,
        callId,
        approveCapability: opts.approveCapability,
      });
      if (capability && outcome.status !== "quota" && outcome.status !== "denied") {
        callsPerCapability.set(capability.name, (callsPerCapability.get(capability.name) ?? 0) + 1);
      }
      if (outcome.status === "ok" && outcome.json !== undefined) {
        const bytes = Buffer.byteLength(outcome.json, "utf8");
        if (capabilityResultsBytes + bytes > MAX_CAPABILITY_RESULTS_BYTES) {
          outcome = { ...outcome, status: "error", reason: `los resultados acumulados superan ${MAX_CAPABILITY_RESULTS_BYTES} bytes`, resultSha256: null };
          delete outcome.json;
          delete outcome.value;
        } else {
          capabilityResultsBytes += bytes;
          capabilityResults.push({ callId, name: parsed.name, result: outcome.value });
        }
      }
      const record: CapabilityCallRecord = {
        taskId,
        callId,
        turn: turnNo,
        name: sanitizeOutput(parsed.name, 64).text,
        status: outcome.status,
        argsSha256: outcome.argsSha256,
        resultSha256: outcome.resultSha256,
        durationMs: Date.now() - callStarted,
        at: new Date().toISOString(),
      };
      capabilityCalls.push(record);
      head = audit(file, "capability_call", {
        ...record,
        granted: capability !== undefined,
        approved: outcome.approved,
        resultBytes: outcome.json === undefined ? null : Buffer.byteLength(outcome.json, "utf8"),
      });
      const shown = outcome.json === undefined ? undefined : sanitizeOutput(redact(outcome.json, policy.env), policy.maxFeedbackBytes);
      previous = {
        kind: "capability_result",
        name: record.name,
        status: outcome.status,
        ...(shown ? { result: shown.text } : {}),
        ...(outcome.reason === undefined ? {} : { reason: sanitizeOutput(redact(outcome.reason, policy.env), 300).text }),
        truncated: shown?.truncated ?? false,
      };
      continue;
    }

    codeAttempts++;
    const iteration = codeAttempts;
    const code = parsed.code;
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

    const extraFiles: Record<string, string> = capabilityResults.length > 0 ? { [CAPABILITY_RESULTS_FILE]: JSON.stringify(capabilityResults) } : {};
    const timeoutMs = Math.max(1, Math.min(policy.limits.timeoutMs, deadline - Date.now()));
    let result: RunResult;
    try {
      result = await run(runOptionsFor(policy, code, timeoutMs, logDir, extraFiles));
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
      turn: turnNo,
      agentProvider,
      model,
      sandboxProvider: policy.provider,
      limits: { ...policy.limits, timeoutMs },
      capabilityResults: capabilityResults.map((r) => r.callId),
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
