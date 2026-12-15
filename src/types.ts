export type Language = "js" | "ts";

export type ProviderName = "nono" | "e2b" | "local-unsafe";

export type RunStatus = "ok" | "failed" | "timeout" | "resource_limit" | "sandbox_error";

export type LimitHit = "time" | "memory" | "output" | null;

export interface Limits {
  /** Tiempo máximo de ejecución en milisegundos. Por defecto 10 000. */
  timeoutMs?: number;
  /** Heap máximo de V8 en MB (--max-old-space-size). Por defecto 256. */
  memoryMb?: number;
  /** Bytes máximos de stdout + stderr. Por defecto 1 MiB. */
  maxOutputBytes?: number;
}

export interface RunOptions {
  /** Código a ejecutar. Excluyente con `testFiles`. */
  code?: string;
  /** Archivos de test para `node --test` (nombre → contenido). Excluyente con `code`. */
  testFiles?: Record<string, string>;
  /**
   * Archivos extra que se copian al directorio de trabajo junto a `code` o
   * `testFiles` (nombre → contenido), por ejemplo el módulo que importan los
   * tests: `{ "solution.mjs": "export const suma = …" }`. Sin rutas.
   */
  files?: Record<string, string>;
  language?: Language;
  limits?: Limits;
  provider: ProviderName;
  /** Obligatorio para `local-unsafe`: confirma que se acepta ejecutar SIN aislamiento. */
  allowUnsafe?: boolean;
  /** Variables de entorno que se pasan explícitamente al código (allowlist). */
  env?: Record<string, string>;
  /** Directorio del log append-only. Debe estar fuera del alcance del código ejecutado. */
  logDir?: string;
  /**
   * Capas opcionales. Solo para tests de defensa en profundidad: desactivar
   * `nodePermission` permite comprobar que el sandbox externo bloquea por sí solo.
   */
  layers?: { nodePermission?: boolean };
}

export interface RunResult {
  status: RunStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  limitHit: LimitHit;
  logId: string;
  provider: ProviderName;
  warnings: string[];
}

export interface ResolvedLimits {
  timeoutMs: number;
  memoryMb: number;
  maxOutputBytes: number;
}

/** Lo que un proveedor recibe para ejecutar. El directorio ya contiene los archivos. */
export interface ExecutionRequest {
  workdir: string;
  mode: "code" | "test";
  /** Archivos a ejecutar: el programa (modo code) o los tests (modo test). */
  entryFiles: string[];
  /** Archivos del directorio de trabajo (nombre → contenido), para proveedores remotos. */
  files: Record<string, string>;
  env: Record<string, string>;
  limits: ResolvedLimits;
  nodePermission: boolean;
}

export interface ExecutionOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outputExceeded: boolean;
  /** El sandbox no llegó a ejecutar el código (fallo de arranque o de infraestructura). */
  sandboxFailed: boolean;
  sandboxError?: string;
}

export interface SandboxProvider {
  readonly name: ProviderName;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
}
