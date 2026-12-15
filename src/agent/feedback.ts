import { randomBytes } from "node:crypto";
import type { RunResult } from "../types.js";
import type { AgentFeedback } from "./types.js";

// Secuencias de escape ANSI (CSI, OSC y escapes de un carácter).
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// Controles C0/C1 salvo \n y \t, más los caracteres de formato que cambian
// cómo se lee el texto sin verse: bidi (U+202A–U+202E, U+2066–U+2069),
// anchos cero (U+200B–U+200F) y BOM.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export const TRUNCATION_NOTE = "\n[… salida truncada por el runner]";

/**
 * Deja la salida del programa lista para volver al modelo como dato:
 * sin ANSI ni caracteres de control o de formato invisibles, con saltos de
 * línea normalizados y cortada a `maxBytes` sin partir un carácter.
 */
export function sanitizeOutput(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(CONTROL, "");
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return { text: clean, truncated: false };
  let out = "";
  let bytes = 0;
  for (const ch of clean) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return { text: out + TRUNCATION_NOTE, truncated: true };
}

export function feedbackFromRun(r: RunResult, maxBytes: number): AgentFeedback {
  const out = sanitizeOutput(r.stdout, maxBytes);
  const err = sanitizeOutput(r.stderr, maxBytes);
  return {
    kind: "execution",
    status: r.status,
    exitCode: r.exitCode,
    limitHit: r.limitHit,
    stdout: out.text,
    stderr: err.text,
    truncated: out.truncated || err.truncated,
  };
}

/**
 * Envuelve contenido no confiable entre marcadores con un nonce aleatorio.
 * Si el contenido contiene el nonce (no debería: se genera después), se
 * genera otro, así que el contenido nunca puede cerrar el bloque.
 */
export function fenceUntrusted(label: string, content: string): string {
  let nonce = randomBytes(8).toString("hex");
  while (content.includes(nonce)) nonce = randomBytes(8).toString("hex");
  return `<<<UNTRUSTED ${label} ${nonce}\n${content}\n>>>UNTRUSTED ${label} ${nonce}`;
}
