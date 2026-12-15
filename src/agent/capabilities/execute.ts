import { createHash } from "node:crypto";
import { validateArgs } from "./schema.js";
import type { AgentTaskOptions, CapabilityCallStatus, ResolvedCapability } from "../types.js";

/**
 * Error pensado para que el agente lo lea: su mensaje llega al modelo (saneado).
 * Cualquier otro error de un handler se reporta como "la capacidad falló",
 * para que detalles internos o secretos no lleguen al modelo.
 */
export class CapabilityError extends Error {
  override name = "CapabilityError";
}

export interface CapabilityOutcome {
  status: CapabilityCallStatus;
  /** Resultado serializado en JSON (solo si status es "ok"). */
  json?: string;
  /** Valor ya pasado por JSON (solo si status es "ok"), para entregarlo al código. */
  value?: unknown;
  /** Motivo apto para el modelo. */
  reason?: string;
  argsSha256: string | null;
  resultSha256: string | null;
  approved: boolean | null;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** JSON con claves ordenadas: el mismo argumento produce siempre el mismo hash. */
const canonical = (args: Readonly<Record<string, unknown>>) =>
  JSON.stringify(Object.fromEntries(Object.keys(args).sort().map((k) => [k, args[k]])));

class HandlerTimeout extends Error {}

async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HandlerTimeout());
    }, ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CallInput {
  capability: ResolvedCapability | undefined;
  requestedName: string;
  args: unknown;
  callsOfThisCapability: number;
  callsLeftInTask: number;
  timeoutMs: number;
  taskId: string;
  callId: string;
  approveCapability: AgentTaskOptions["approveCapability"];
}

/**
 * Ejecuta una petición de capacidad siguiendo el orden del ADR 0002:
 * declarada → cuota → argumentos → aprobación → handler con timeout → resultado JSON acotado.
 * Nunca lanza: todo termina en un estado.
 */
export async function executeCapability(input: CallInput): Promise<CapabilityOutcome> {
  const none = { argsSha256: null, resultSha256: null, approved: null };
  const cap = input.capability;
  if (!cap) return { status: "denied", reason: `la capacidad "${input.requestedName}" no está otorgada`, ...none };
  if (input.callsLeftInTask <= 0) return { status: "quota", reason: "se agotaron las llamadas a capacidades de esta tarea", ...none };
  if (input.callsOfThisCapability >= cap.maxCalls) return { status: "quota", reason: `se agotaron las ${cap.maxCalls} llamadas a ${cap.name}`, ...none };

  const checked = validateArgs(cap.compiled, input.args);
  if (!checked.ok) return { status: "denied", reason: `argumentos inválidos: ${checked.errors.slice(0, 5).join("; ")}`, ...none };
  const args = checked.value;
  const argsSha256 = sha256(canonical(args));

  let approved: boolean | null = null;
  if (cap.requiresApproval) {
    try {
      approved = input.approveCapability ? (await input.approveCapability({ name: cap.name, args }, { taskId: input.taskId, callId: input.callId })) === true : false;
    } catch {
      approved = false;
    }
    if (!approved) return { status: "rejected", reason: "la llamada no fue aprobada", argsSha256, resultSha256: null, approved };
  }

  let raw: unknown;
  try {
    raw = await withTimeout(input.timeoutMs, (signal) => cap.handler(args, { taskId: input.taskId, callId: input.callId, signal }));
  } catch (err) {
    if (err instanceof HandlerTimeout) return { status: "timeout", reason: `la capacidad no respondió en ${input.timeoutMs} ms`, argsSha256, resultSha256: null, approved };
    const reason = err instanceof CapabilityError ? err.message : "la capacidad falló";
    return { status: "error", reason, argsSha256, resultSha256: null, approved };
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    json = undefined;
  }
  if (json === undefined) return { status: "error", reason: "la capacidad devolvió un valor que no es JSON", argsSha256, resultSha256: null, approved };
  if (Buffer.byteLength(json, "utf8") > cap.maxResultBytes) {
    return { status: "error", reason: `el resultado supera ${cap.maxResultBytes} bytes`, argsSha256, resultSha256: null, approved };
  }
  return { status: "ok", json, value: JSON.parse(json) as unknown, argsSha256, resultSha256: sha256(json), approved };
}
