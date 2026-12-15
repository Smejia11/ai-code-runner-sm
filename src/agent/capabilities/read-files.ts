import { constants, realpathSync, statSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CapabilityError } from "./execute.js";
import type { CapabilityDefinition, CapabilityTraits } from "../types.js";

export interface ReadFilesOptions {
  /** Directorio raíz. Solo se puede leer dentro de él. Debe existir. */
  root: string;
  /** Nombre de la capacidad. Por defecto "files.read". */
  name?: string;
  /** Tamaño máximo por archivo. Por defecto 64 KiB, máximo 1 MiB. */
  maxBytes?: number;
  /** Permitir archivos o carpetas que empiezan con "." (por ejemplo .env). Por defecto false. */
  allowHidden?: boolean;
  /** Extensiones permitidas, por ejemplo [".md", ".json"]. Por defecto cualquiera. */
  extensions?: string[];
  maxCalls?: number;
  requiresApproval?: boolean;
  /** Por defecto { privateData: true }: un archivo local suele ser privado. */
  traits?: CapabilityTraits;
}

const MAX_PATH = 512;
const SAFE_PATH = "[A-Za-z0-9_./ -]+";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/**
 * Capacidad de solo lectura confinada a `root`:
 * - ruta relativa con caracteres simples, sin "..", sin segmentos ocultos (por defecto);
 * - la ruta real (symlinks resueltos) debe quedar dentro de la ruta real de `root`;
 * - el último componente se abre con O_NOFOLLOW y O_NONBLOCK (un FIFO no bloquea);
 * - solo archivos regulares con un único enlace (sin hardlinks hacia fuera);
 * - se leen como mucho maxBytes + 1 bytes, aunque el archivo crezca mientras tanto.
 */
export function readFiles(options: ReadFilesOptions): CapabilityDefinition {
  if (options === null || typeof options !== "object" || typeof options.root !== "string") throw new TypeError("readFiles: root es obligatorio");
  let rootReal: string;
  try {
    rootReal = realpathSync(options.root);
  } catch {
    throw new TypeError(`readFiles: root no existe: ${options.root}`);
  }
  if (!statSync(rootReal).isDirectory()) throw new TypeError("readFiles: root debe ser un directorio");
  const maxBytes = options.maxBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576) throw new TypeError("readFiles: maxBytes debe estar entre 1 y 1048576");
  const extensions = options.extensions?.map((e) => e.toLowerCase());
  const allowHidden = options.allowHidden === true;

  async function handler(args: Readonly<Record<string, string | number | boolean>>) {
    const requested = String(args.path);
    const segments = requested.split("/");
    if (isAbsolute(requested) || segments.some((s) => s === ".." || s === "")) throw new CapabilityError("la ruta debe ser relativa a la raíz, sin '..' ni '//'");
    if (!allowHidden && segments.some((s) => s.startsWith("."))) throw new CapabilityError("no se permiten archivos ni carpetas ocultos");
    if (extensions && !extensions.some((e) => requested.toLowerCase().endsWith(e))) throw new CapabilityError(`extensión no permitida; usa: ${extensions.join(", ")}`);

    let real: string;
    try {
      real = await realpath(resolve(rootReal, requested));
    } catch {
      throw new CapabilityError("el archivo no existe");
    }
    const rel = relative(rootReal, real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || !real.startsWith(rootReal + sep)) throw new CapabilityError("la ruta sale de la raíz permitida");

    let handle;
    try {
      handle = await open(real, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    } catch {
      throw new CapabilityError("no se pudo abrir el archivo");
    }
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw new CapabilityError("solo se pueden leer archivos regulares");
      if (st.nlink > 1) throw new CapabilityError("el archivo tiene varios enlaces (hardlink); no se lee");
      if (st.size > maxBytes) throw new CapabilityError(`el archivo supera ${maxBytes} bytes`);
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
      if (bytesRead > maxBytes) throw new CapabilityError(`el archivo supera ${maxBytes} bytes`);
      return { path: rel.split(sep).join("/"), bytes: bytesRead, content: buffer.subarray(0, bytesRead).toString("utf8") };
    } finally {
      await handle.close();
    }
  }

  return {
    name: options.name ?? "files.read",
    description: `Lee un archivo de texto (máx. ${maxBytes} bytes) dentro de una carpeta permitida. La ruta es relativa a esa carpeta.`,
    parameters: {
      type: "object",
      properties: { path: { type: "string", maxLength: MAX_PATH, minLength: 1, pattern: SAFE_PATH, description: "Ruta relativa, por ejemplo docs/guia.md" } },
      required: ["path"],
    },
    handler,
    ...(options.maxCalls === undefined ? {} : { maxCalls: options.maxCalls }),
    ...(options.requiresApproval === undefined ? {} : { requiresApproval: options.requiresApproval }),
    traits: options.traits ?? { privateData: true },
    maxResultBytes: Math.min(1_048_576, maxBytes * 2 + 1024),
  };
}
