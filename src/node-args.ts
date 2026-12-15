import type { ExecutionRequest } from "./types.js";

export const BOOT_FILE = "__aicr_boot.cjs";

/** Preload que marca el arranque real del código (ver START_MARKER en exec.ts). */
/**
 * Se ejecuta con --require antes del código: marca el arranque (para detectar fallos del
 * sandbox) y bloquea las conexiones a sockets Unix del anfitrión (ver THREAT-MODEL.md).
 */
export const BOOT_SOURCE = [
  "\"use strict\";",
  "process.stderr.write(\"\\u0000AICR_STARTED\\u0000\");",
  "// Bloquea conexiones a sockets Unix (por ruta o abstractos) antes de que corra el código.",
  "// Node >= 25: --permission sin --allow-net ya deniega la red, sockets Unix incluidos.",
  "// Node 22/24: el Permission Model no cubre la red. Con --permission, process.binding está",
  "// denegado, así que el código no puede llegar a pipe_wrap por debajo de esta comprobación.",
  "// Es endurecimiento en JavaScript, no una frontera del sistema (ver THREAT-MODEL.md).",
  "(() => {",
  "  const net = require(\"node:net\");",
  "  const original = net.Socket.prototype.connect;",
  "  const isUnix = (args) => {",
  "    let o = args[0];",
  "    if (Array.isArray(o)) o = o[0];",
  "    if (typeof o === \"string\") return !/^\\d+$/.test(o);",
  "    return o !== null && typeof o === \"object\" && o.path !== undefined && o.path !== null;",
  "  };",
  "  function connect(...args) {",
  "    if (isUnix(args)) {",
  "      const err = new Error(\"ai-code-runner-sm: las conexiones a sockets Unix están bloqueadas en el sandbox\");",
  "      err.code = \"ERR_ACCESS_DENIED\";",
  "      // Como el Permission Model de Node 26: el error llega por el evento \"error\" del socket.",
  "      process.nextTick(() => this.destroy(err));",
  "      return this;",
  "    }",
  "    return Reflect.apply(original, this, args);",
  "  }",
  "  Object.defineProperty(net.Socket.prototype, \"connect\", { value: connect, writable: false, configurable: false, enumerable: false });",
  "})();",
  "",
].join("\n");

const nodeMajor = (version: string) => Number(version.replace(/^v/, "").split(".")[0]);

/**
 * Argumentos de `node` con el Permission Model como capa extra.
 * No es un límite de seguridad frente a código malicioso (ver THREAT-MODEL.md):
 * el aislamiento real lo da el proveedor (nono o microVM).
 *
 * Se omiten a propósito --allow-child-process, --allow-worker, --allow-addons,
 * --allow-wasi y --allow-net: todo eso queda denegado.
 */
export function buildNodeArgs(dir: string, req: Pick<ExecutionRequest, "mode" | "entryFiles" | "limits" | "nodePermission">, nodeVersion = process.version): string[] {
  const permission = req.nodePermission ? ["--permission", `--allow-fs-read=${dir}`, `--allow-fs-write=${dir}`] : [];
  const args = [
    ...permission,
    `--max-old-space-size=${req.limits.memoryMb}`,
    "--disable-warning=ExperimentalWarning",
    "--require",
    `${dir}/${BOOT_FILE}`,
  ];
  if (req.mode === "test") {
    // node --test lanza un proceso por archivo; sin --allow-child-process eso falla,
    // así que los tests corren en el mismo proceso. Las rutas van relativas al
    // directorio de trabajo (cwd), porque el runner expande patrones leyendo
    // directorios y el Permission Model no deja leer fuera de `dir`.
    const isolation = nodeMajor(nodeVersion) >= 23 ? "--test-isolation=none" : "--experimental-test-isolation=none";
    // Reporter TAP fijo: desde Node 24 el reporter por defecto cambia según el entorno,
    // y la salida debe ser estable para quien la procese.
    return [...args, "--test", isolation, "--test-reporter=tap", ...req.entryFiles];
  }
  return [...args, `${dir}/${req.entryFiles[0]}`];
}
