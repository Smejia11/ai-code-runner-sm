import { execFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { spawnLimited } from "../exec.js";
import { buildNodeArgs } from "../node-args.js";
import type { ExecutionOutcome, ExecutionRequest, LaunchRequest, LaunchSpec, SandboxProvider } from "../types.js";

const execFileP = promisify(execFile);

/**
 * Ruta absoluta de nono: NONO_BIN o la primera coincidencia en el PATH del host.
 * Se resuelve antes de lanzar el proceso, porque el entorno del sandbox no hereda el PATH.
 */
export function nonoBinary(): string {
  if (process.env.NONO_BIN) return process.env.NONO_BIN;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "nono");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // seguir buscando
    }
  }
  return "nono";
}

/**
 * Proveedor local con nono (Landlock en Linux, Seatbelt en macOS).
 * - Lectura/escritura solo en el directorio de trabajo; lectura de la instalación de Node.
 * - Red bloqueada (--block-net) y, en Linux, namespaces nuevos de red y montaje
 *   (/tmp privado), de modo que lo escrito en /tmp no llega al host.
 * - HOME apunta a un directorio vacío y descartable; no se hereda el entorno del host.
 */
export class NonoProvider implements SandboxProvider {
  readonly name = "nono" as const;

  /** Comando, argumentos y entorno de nono para `nodeArgs`; `cleanup` borra el HOME temporal. */
  launchSpec(req: LaunchRequest): LaunchSpec {
    const nodeExe = process.execPath;
    const nodeRoot = dirname(dirname(nodeExe));
    const fakeHome = mkdtempSync(join(tmpdir(), "aicr-home-"));
    const args = [
      "run",
      "--silent",
      "--block-net",
      ...(process.platform === "linux" ? ["--isolate", "net,mounts"] : []),
      "--allow",
      req.workdir,
      "--read",
      nodeRoot,
      "--allow-cwd",
      "--",
      nodeExe,
      ...req.nodeArgs,
    ];
    return {
      command: nonoBinary(),
      args,
      cwd: req.workdir,
      env: { PATH: "/usr/bin:/bin", HOME: fakeHome, ...req.env },
      cleanup: () => rmSync(fakeHome, { recursive: true, force: true }),
    };
  }

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    const spec = this.launchSpec({ workdir: req.workdir, env: req.env, nodeArgs: buildNodeArgs(req.workdir, req) });
    try {
      return await spawnLimited({ ...spec, timeoutMs: req.limits.timeoutMs, maxOutputBytes: req.limits.maxOutputBytes, onSpawn: req.onSpawn });
    } finally {
      spec.cleanup();
    }
  }
}

/** true si nono está instalado y puede crear el sandbox en esta máquina. */
export async function nonoAvailable(): Promise<boolean> {
  const fakeHome = mkdtempSync(join(tmpdir(), "aicr-probe-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "aicr-probe-cwd-"));
  try {
    const { stdout } = await execFileP(
      nonoBinary(),
      ["run", "--silent", "--block-net", ...(process.platform === "linux" ? ["--isolate", "net,mounts"] : []), "--read", dirname(dirname(process.execPath)), "--allow-cwd", "--", process.execPath, "-e", "console.log('ok')"],
      { cwd, env: { PATH: "/usr/bin:/bin", HOME: fakeHome }, timeout: 15_000 },
    );
    return stdout.trim() === "ok";
  } catch {
    return false;
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}
