import { createHash } from "node:crypto";
import { join } from "node:path";
import { appendLog } from "../log.js";

export const AUDIT_FILE = "agent-audit.jsonl";

export const auditFile = (logDir: string) => join(logDir, AUDIT_FILE);

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export type AuditEvent =
  | "task_started"
  | "iteration"
  | "invalid_response"
  | "agent_error"
  | "rejected"
  | "capability_call"
  | "task_finished";

/**
 * Escribe un evento en el log de auditoría de agentes (cadena SHA-256 propia,
 * separada de runs.jsonl). Nunca recibe el código ni la instrucción: solo sus
 * hashes, y textos ya saneados y recortados.
 */
export function audit(file: string, event: AuditEvent, data: Record<string, unknown>): string {
  return appendLog(file, { type: event, at: new Date().toISOString(), ...data });
}
