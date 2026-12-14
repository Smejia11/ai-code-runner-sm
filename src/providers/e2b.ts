import { buildNodeArgs } from "../node-args.js";
import type { ExecutionOutcome, ExecutionRequest, SandboxProvider } from "../types.js";

const REMOTE_DIR = "/home/user/aicr";

// Tipos mínimos del SDK; el paquete es una peer dependency opcional.
interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
interface E2BSandbox {
  files: { write(path: string, data: string): Promise<unknown> };
  commands: { run(cmd: string, opts?: { timeoutMs?: number; envs?: Record<string, string>; cwd?: string }): Promise<CommandResult> };
  kill(): Promise<unknown>;
}
interface E2BModule {
  Sandbox: { create(opts?: { timeoutMs?: number; allowInternetAccess?: boolean }): Promise<E2BSandbox> };
}

const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const failure = (message: string): ExecutionOutcome => ({
  stdout: "",
  stderr: "",
  exitCode: null,
  signal: null,
  timedOut: false,
  outputExceeded: false,
  sandboxFailed: true,
  sandboxError: message,
});

/**
 * Proveedor remoto: microVM Firecracker de E2B, sin acceso a internet.
 * Requiere `npm i @e2b/code-interpreter` y la variable E2B_API_KEY.
 * El código se ejecuta en la nube de E2B: no lo uses con datos que no puedan salir de tu red.
 */
export class E2BProvider implements SandboxProvider {
  readonly name = "e2b" as const;

  async execute(req: ExecutionRequest): Promise<ExecutionOutcome> {
    if (!process.env.E2B_API_KEY) return failure("falta la variable de entorno E2B_API_KEY");
    let mod: E2BModule;
    try {
      mod = (await import("@e2b/code-interpreter" as string)) as E2BModule;
    } catch {
      return failure("instala la dependencia opcional @e2b/code-interpreter");
    }

    let sbx: E2BSandbox | undefined;
    try {
      sbx = await mod.Sandbox.create({ timeoutMs: req.limits.timeoutMs + 60_000, allowInternetAccess: false });
      for (const [name, content] of Object.entries(req.files)) {
        await sbx.files.write(`${REMOTE_DIR}/${name}`, content);
      }
      const version = (await sbx.commands.run("node --version")).stdout.trim();
      const cmd = ["node", ...buildNodeArgs(REMOTE_DIR, req, version)].map(shellQuote).join(" ");
      const started = Date.now();
      try {
        const r = await sbx.commands.run(cmd, { timeoutMs: req.limits.timeoutMs, envs: req.env, cwd: REMOTE_DIR });
        return this.toOutcome(r, false, req.limits.maxOutputBytes);
      } catch (e) {
        const r = e as Partial<CommandResult>;
        if (typeof r.exitCode === "number") return this.toOutcome(r as CommandResult, false, req.limits.maxOutputBytes);
        const timedOut = Date.now() - started >= req.limits.timeoutMs;
        if (timedOut) return { ...failure(""), sandboxFailed: false, timedOut: true };
        throw e;
      }
    } catch (e) {
      return failure(e instanceof Error ? e.message : String(e));
    } finally {
      await sbx?.kill().catch(() => undefined);
    }
  }

  private toOutcome(r: CommandResult, timedOut: boolean, maxOutputBytes: number): ExecutionOutcome {
    const START = "\u0000AICR_STARTED\u0000";
    const outputExceeded = Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr) > maxOutputBytes;
    return {
      stdout: outputExceeded ? r.stdout.slice(0, maxOutputBytes) : r.stdout,
      stderr: r.stderr.replace(START, ""),
      exitCode: r.exitCode,
      signal: null,
      timedOut,
      outputExceeded,
      sandboxFailed: !r.stderr.includes(START),
    };
  }
}
