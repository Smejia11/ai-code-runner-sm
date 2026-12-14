import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const GENESIS = "0".repeat(64);

interface LogLine {
  prev: string;
  hash: string;
  entry: Record<string, unknown>;
}

const digest = (prev: string, entry: Record<string, unknown>) =>
  createHash("sha256").update(prev).update(JSON.stringify(entry)).digest("hex");

function lastHash(file: string): string {
  if (!existsSync(file)) return GENESIS;
  const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  const last = lines.at(-1);
  if (!last) return GENESIS;
  return (JSON.parse(last) as LogLine).hash;
}

/**
 * Agrega una entrada al log JSONL. Cada línea incluye el hash de la anterior,
 * así que borrar o editar una entrada rompe la cadena y `verifyLog` lo detecta.
 * El archivo se abre solo en modo append.
 */
export function appendLog(file: string, entry: Record<string, unknown>): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const prev = lastHash(file);
  const hash = digest(prev, entry);
  appendFileSync(file, JSON.stringify({ prev, hash, entry } satisfies LogLine) + "\n", { mode: 0o600, flag: "a" });
  return hash;
}

export interface VerifyResult {
  valid: boolean;
  entries: number;
  error?: string;
}

/** Recorre la cadena de hashes y reporta la primera inconsistencia. */
export function verifyLog(file: string): VerifyResult {
  if (!existsSync(file)) return { valid: false, entries: 0, error: "el log no existe" };
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let prev = GENESIS;
  for (const [i, raw] of lines.entries()) {
    let line: LogLine;
    try {
      line = JSON.parse(raw) as LogLine;
    } catch {
      return { valid: false, entries: i, error: `línea ${i + 1}: JSON inválido` };
    }
    if (line.prev !== prev) return { valid: false, entries: i, error: `línea ${i + 1}: la cadena está rota` };
    if (digest(line.prev, line.entry) !== line.hash) return { valid: false, entries: i, error: `línea ${i + 1}: hash no coincide` };
    prev = line.hash;
  }
  return { valid: true, entries: lines.length };
}
