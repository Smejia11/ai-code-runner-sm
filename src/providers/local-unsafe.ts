import { spawnLimited } from "../exec.js";
import { buildNodeArgs } from "../node-args.js";
import type { ExecutionOutcome, ExecutionRequest, SandboxProvider } from "../types.js";

/**
 * SOLO PARA DESARROLLO. Ejecuta con `node --permission` y límites, pero sin
 * aislamiento del sistema operativo: el código malicioso puede saltarse el
 * Permission Model. Nunca lo uses con código no confiable.
 */
export class LocalUnsafeProvider implements SandboxProvider {
  readonly name = "local-unsafe" as const;

  execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    return spawnLimited({
      command: process.execPath,
      args: buildNodeArgs(req.workdir, req),
      cwd: req.workdir,
      env: { PATH: "/usr/bin:/bin", ...req.env },
      timeoutMs: req.limits.timeoutMs,
      maxOutputBytes: req.limits.maxOutputBytes,
    });
  }
}
