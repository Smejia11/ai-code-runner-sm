import { existsSync, readFileSync } from "node:fs";
import { verifyLog } from "../log.js";
import { auditFile } from "./audit.js";
import type { IterationRecord } from "./types.js";

export interface HistoryOptions {
  /** Último hash conocido (`auditHead`), para detectar truncado o reescritura. */
  expectedHead?: string;
}

/**
 * Devuelve las iteraciones de una tarea en orden. Antes de leer verifica la
 * cadena de hashes del log de auditoría: si no es íntegra, lanza en vez de
 * devolver un historial que podría estar alterado.
 */
export function getTaskHistory(logDir: string, taskId: string, options: HistoryOptions = {}): IterationRecord[] {
  const file = auditFile(logDir);
  if (!existsSync(file)) return [];
  const check = verifyLog(file, options.expectedHead === undefined ? {} : { expectedHead: options.expectedHead });
  if (!check.valid) throw new Error(`el log de auditoría no es íntegro: ${check.error ?? "error desconocido"}`);
  const records: IterationRecord[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw) continue;
    const { entry } = JSON.parse(raw) as { entry: Record<string, unknown> };
    if (entry.taskId !== taskId || (entry.type !== "iteration" && entry.type !== "invalid_response")) continue;
    records.push({
      taskId,
      executionId: (entry.executionId as string | null) ?? null,
      parentExecutionId: (entry.parentExecutionId as string | null) ?? null,
      iteration: entry.iteration as number,
      codeSha256: (entry.codeSha256 as string | null) ?? null,
      status: entry.type === "invalid_response" ? "invalid_response" : (entry.status as IterationRecord["status"]),
      exitCode: (entry.exitCode as number | null) ?? null,
      limitHit: (entry.limitHit as IterationRecord["limitHit"]) ?? null,
      durationMs: (entry.durationMs as number) ?? 0,
      at: entry.at as string,
    });
  }
  return records;
}
