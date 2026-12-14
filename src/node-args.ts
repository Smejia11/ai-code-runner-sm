import type { ExecutionRequest } from "./types.js";

export const BOOT_FILE = "__aicr_boot.cjs";

/** Preload que marca el arranque real del código (ver START_MARKER en exec.ts). */
export const BOOT_SOURCE = `process.stderr.write("\\u0000AICR_STARTED\\u0000");\n`;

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
