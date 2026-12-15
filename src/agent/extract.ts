export type ExtractResult = { ok: true; code: string } | { ok: false; reason: string };

const OPEN = /^\s*```([A-Za-z0-9_+-]*)\s*$/;
const CLOSE = /^\s*```\s*$/;
const LANGS = new Set(["", "js", "javascript", "mjs", "cjs", "node", "ts", "typescript", "mts", "cts"]);

type Block = { lang: string; body: string };

/** Encuentra los bloques cercados. Devuelve un motivo si la respuesta está mal formada. */
function findBlocks(reply: string): Block[] | string {
  const lines = reply.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let current: string[] | null = null;
  let lang = "";
  for (const line of lines) {
    if (current === null) {
      const m = OPEN.exec(line);
      if (m) {
        lang = (m[1] ?? "").toLowerCase();
        current = [];
      }
    } else if (CLOSE.test(line)) {
      blocks.push({ lang, body: current.join("\n") });
      current = null;
    } else {
      current.push(line);
    }
  }
  if (current !== null) return "hay un bloque de código sin cerrar";
  return blocks;
}

function codeFrom(block: Block, maxBytes: number): ExtractResult {
  if (!LANGS.has(block.lang)) return { ok: false, reason: `lenguaje de bloque no admitido: ${block.lang.slice(0, 20)}` };
  const code = block.body;
  if (code.trim() === "") return { ok: false, reason: "el bloque de código está vacío" };
  if (code.includes("\0")) return { ok: false, reason: "el código contiene NUL" };
  if (Buffer.byteLength(code, "utf8") > maxBytes) return { ok: false, reason: `el código supera ${maxBytes} bytes` };
  return { ok: true, code };
}

/**
 * Extrae el código de la respuesta del agente. La respuesta es texto NO
 * confiable: se exige exactamente un bloque cercado (```js … ```), sin NUL y
 * dentro del tamaño máximo. Nada fuera del bloque se interpreta.
 */
export function extractCode(reply: string, maxBytes: number): ExtractResult {
  if (typeof reply !== "string") return { ok: false, reason: "la respuesta no es texto" };
  const blocks = findBlocks(reply);
  if (typeof blocks === "string") return { ok: false, reason: blocks };
  if (blocks.length === 0) return { ok: false, reason: "la respuesta no tiene un bloque de código" };
  if (blocks.length > 1) return { ok: false, reason: `la respuesta tiene ${blocks.length} bloques de código; se espera exactamente uno` };
  return codeFrom(blocks[0] as Block, maxBytes);
}

export type ParsedReply =
  | { kind: "code"; code: string }
  | { kind: "capability"; name: string; args: unknown }
  | { kind: "invalid"; reason: string };

/** Tamaño máximo de un bloque ```capability. */
export const MAX_CAPABILITY_REQUEST_BYTES = 16 * 1024;

/**
 * Interpreta la respuesta completa: exactamente un bloque, que es código o una
 * petición ```capability con JSON { "name": "…", "args": { … } }.
 * Nunca ejecuta ni evalúa nada; solo hace JSON.parse de un texto acotado.
 */
export function parseReply(reply: unknown, maxCodeBytes: number): ParsedReply {
  if (typeof reply !== "string") return { kind: "invalid", reason: "la respuesta no es texto" };
  const blocks = findBlocks(reply);
  if (typeof blocks === "string") return { kind: "invalid", reason: blocks };
  if (blocks.length === 0) return { kind: "invalid", reason: "la respuesta no tiene un bloque de código ni de capacidad" };
  if (blocks.length > 1) return { kind: "invalid", reason: `la respuesta tiene ${blocks.length} bloques; se espera exactamente uno (código o capacidad)` };
  const block = blocks[0] as Block;
  if (block.lang !== "capability") {
    const r = codeFrom(block, maxCodeBytes);
    return r.ok ? { kind: "code", code: r.code } : { kind: "invalid", reason: r.reason };
  }
  if (Buffer.byteLength(block.body, "utf8") > MAX_CAPABILITY_REQUEST_BYTES) {
    return { kind: "invalid", reason: `la petición de capacidad supera ${MAX_CAPABILITY_REQUEST_BYTES} bytes` };
  }
  let request: unknown;
  try {
    request = JSON.parse(block.body);
  } catch {
    return { kind: "invalid", reason: "la petición de capacidad no es JSON válido" };
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return { kind: "invalid", reason: 'la petición debe ser un objeto { "name": …, "args": { … } }' };
  }
  const { name, args, ...rest } = request as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return { kind: "invalid", reason: "la petición solo admite name y args" };
  if (typeof name !== "string" || name === "") return { kind: "invalid", reason: "falta name en la petición de capacidad" };
  return { kind: "capability", name: name.slice(0, 64), args: args === undefined ? {} : args };
}
