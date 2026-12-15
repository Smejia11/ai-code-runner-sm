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

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Interpreta una línea del log y comprueba su forma. Devuelve null si la línea
 * no es un objeto con `prev` y `hash` hexadecimales y un `entry` objeto.
 * El fuzzing encontró que líneas como `null` o sin `entry` hacían lanzar
 * excepciones en vez de reportar el log como inválido.
 */
function parseLine(raw: string): LogLine | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { prev, hash, entry } = value as Record<string, unknown>;
  if (typeof prev !== "string" || !HEX64.test(prev)) return null;
  if (typeof hash !== "string" || !HEX64.test(hash)) return null;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
  return { prev, hash, entry: entry as Record<string, unknown> };
}

function lastHash(file: string): string {
  if (!existsSync(file)) return GENESIS;
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const last = lines.at(-1);
  if (!last) return GENESIS;
  const line = parseLine(last);
  // Falla cerrado: no se encadena una entrada nueva a un log corrupto.
  if (!line) throw new Error(`el log ${file} está corrupto: revísalo con verifyLog() antes de seguir`);
  return line.hash;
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
  /** Hash de la última entrada válida (el de génesis si no hay ninguna). */
  head: string;
  error?: string;
}

export interface VerifyOptions {
  /**
   * Último hash que devolvió `appendLog`, guardado fuera del alcance de quien
   * puede escribir el log. Sin él, truncar el final del archivo o reescribir
   * toda la cadena no se puede detectar (ver THREAT-MODEL.md).
   */
  expectedHead?: string;
}

/**
 * Recorre la cadena de hashes y reporta la primera inconsistencia.
 * Nunca lanza por el contenido del archivo: un log corrupto es `valid: false`.
 */
export function verifyLog(file: string, options: VerifyOptions = {}): VerifyResult {
  if (!existsSync(file)) return { valid: false, entries: 0, head: GENESIS, error: "el log no existe" };
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let prev = GENESIS;
  for (const [i, raw] of lines.entries()) {
    const line = parseLine(raw);
    if (!line) return { valid: false, entries: i, head: prev, error: `línea ${i + 1}: formato inválido` };
    if (line.prev !== prev) return { valid: false, entries: i, head: prev, error: `línea ${i + 1}: la cadena está rota` };
    if (digest(line.prev, line.entry) !== line.hash) return { valid: false, entries: i, head: prev, error: `línea ${i + 1}: hash no coincide` };
    prev = line.hash;
  }
  if (options.expectedHead !== undefined && options.expectedHead !== prev) {
    return { valid: false, entries: lines.length, head: prev, error: "el último hash no coincide con el esperado: el log se truncó o se reescribió" };
  }
  return { valid: true, entries: lines.length, head: prev };
}
