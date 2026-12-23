import { execFile } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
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

  /** Comando, argumentos y entorno de nono para `nodeArgs`; el HOME temporal lo crea `newDir`. */
  async launchSpec(req: LaunchRequest): Promise<LaunchSpec> {
    const nodeExe = process.execPath;
    const nodeRoot = dirname(dirname(nodeExe));
    // nono deja archivos en TMPDIR (61 MB por proceso) que no borra si lo matan: van a un
    // directorio propio, que se borra siempre. HOME debe estar DENTRO de TMPDIR: así nono no
    // da al código su permiso de escritura habitual sobre TMPDIR (should_skip_group_allow_path).
    const nonoTmp = await req.newDir("aicr-home-");
    const fakeHome = join(nonoTmp, "home");
    await mkdir(fakeHome, { mode: 0o700 });
    const { HOME, TMPDIR } = req.env;
    const userEnv = JSON.stringify({ HOME, TMPDIR }); // las que no pidió el usuario se omiten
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
      env: { PATH: "/usr/bin:/bin", ...req.env, HOME: fakeHome, TMPDIR: nonoTmp, AICR_USER_ENV: userEnv },
    };
  }

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    const spec = await this.launchSpec({ workdir: req.workdir, env: req.env, newDir: req.newDir, nodeArgs: buildNodeArgs(req.workdir, req) });
    return spawnLimited({ ...spec, timeoutMs: req.limits.timeoutMs, maxOutputBytes: req.limits.maxOutputBytes, onSpawn: req.onSpawn });
  }
}

/** true si nono está instalado y puede crear el sandbox en esta máquina. */
export async function nonoAvailable(): Promise<boolean> {
  const nonoTmp = mkdtempSync(join(tmpdir(), "aicr-probe-home-"));
  const fakeHome = join(nonoTmp, "home");
  const cwd = mkdtempSync(join(tmpdir(), "aicr-probe-cwd-"));
  // Con el disco lleno no debe terminar por su cuenta (ver NO_STATE_MARKER): se mata antes.
  const probe = "if (process.env.NONO_CAP_FILE === '/dev/null') setTimeout(() => {}, 30_000); else console.log('ok')";
  try {
    mkdirSync(fakeHome, { mode: 0o700 });
    const { stdout } = await execFileP(
      nonoBinary(),
      ["run", "--silent", "--block-net", ...(process.platform === "linux" ? ["--isolate", "net,mounts"] : []), "--read", dirname(dirname(process.execPath)), "--allow-cwd", "--", process.execPath, "-e", probe],
      { cwd, env: { PATH: "/usr/bin:/bin", HOME: fakeHome, TMPDIR: nonoTmp }, timeout: 15_000, killSignal: "SIGKILL" },
    );
    return stdout.trim() === "ok";
  } catch {
    return false;
  } finally {
    rmSync(nonoTmp, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}
