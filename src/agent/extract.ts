export type ExtractResult = { ok: true; code: string } | { ok: false; reason: string };

const OPEN = /^\s*```([A-Za-z0-9_+-]*)\s*$/;
const CLOSE = /^\s*```\s*$/;
const LANGS = new Set(["", "js", "javascript", "mjs", "cjs", "node", "ts", "typescript", "mts", "cts"]);

/**
 * Extrae el código de la respuesta del agente. La respuesta es texto NO
 * confiable: se exige exactamente un bloque cercado (```js … ```), sin NUL y
 * dentro del tamaño máximo. Nada fuera del bloque se interpreta.
 */
export function extractCode(reply: string, maxBytes: number): ExtractResult {
  if (typeof reply !== "string") return { ok: false, reason: "la respuesta no es texto" };
  const lines = reply.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (current === null) {
      const m = OPEN.exec(line);
      if (m) {
        if (!LANGS.has((m[1] ?? "").toLowerCase())) return { ok: false, reason: `lenguaje de bloque no admitido: ${(m[1] ?? "").slice(0, 20)}` };
        current = [];
      }
    } else if (CLOSE.test(line)) {
      blocks.push(current.join("\n"));
      current = null;
    } else {
      current.push(line);
    }
  }
  if (current !== null) return { ok: false, reason: "hay un bloque de código sin cerrar" };
  if (blocks.length === 0) return { ok: false, reason: "la respuesta no tiene un bloque de código" };
  if (blocks.length > 1) return { ok: false, reason: `la respuesta tiene ${blocks.length} bloques de código; se espera exactamente uno` };
  const code = blocks[0] ?? "";
  if (code.trim() === "") return { ok: false, reason: "el bloque de código está vacío" };
  if (code.includes("\0")) return { ok: false, reason: "el código contiene NUL" };
  if (Buffer.byteLength(code, "utf8") > maxBytes) return { ok: false, reason: `el código supera ${maxBytes} bytes` };
  return { ok: true, code };
}
