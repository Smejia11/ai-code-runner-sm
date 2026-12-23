import { spawnLimited } from "../exec.js";
import { buildNodeArgs } from "../node-args.js";
import type { ExecutionOutcome, ExecutionRequest, LaunchRequest, LaunchSpec, SandboxProvider } from "../types.js";

/**
 * SOLO PARA DESARROLLO. Ejecuta con `node --permission` y límites, pero sin
 * aislamiento del sistema operativo: el código malicioso puede saltarse el
 * Permission Model. Nunca lo uses con código no confiable.
 */
export class LocalUnsafeProvider implements SandboxProvider {
  readonly name = "local-unsafe" as const;

  launchSpec(req: LaunchRequest): Promise<LaunchSpec> {
    return Promise.resolve({ command: process.execPath, args: req.nodeArgs, cwd: req.workdir, env: { PATH: "/usr/bin:/bin", ...req.env } });
  }

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    const spec = await this.launchSpec({ workdir: req.workdir, env: req.env, newDir: req.newDir, nodeArgs: buildNodeArgs(req.workdir, req) });
    return spawnLimited({ ...spec, timeoutMs: req.limits.timeoutMs, maxOutputBytes: req.limits.maxOutputBytes, onSpawn: req.onSpawn });
  }
}
