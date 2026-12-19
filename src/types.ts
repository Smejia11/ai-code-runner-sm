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
  /**
   * Recibe métricas de la ejecución al terminar (ver `RunTelemetry`). Corre en el
   * proceso host, fuera del sandbox. Nunca incluye código, salida ni entorno. Si
   * lanza o rechaza, el resultado no cambia y el error queda en `warnings`.
   */
  onTelemetry?: (telemetry: RunTelemetry) => void | Promise<void>;
}

/** Duraciones por fase de una ejecución, en milisegundos. */
export interface RunPhases {
  /** Validación y escritura de archivos en el directorio de trabajo. */
  prepareMs: number;
  /** Desde lanzar el proceso hasta que el código empieza (arranque de nono/microVM + Node). `null` si no llegó a empezar. */
  bootMs: number | null;
  /** Desde que el código empieza hasta que el proceso termina. `null` si no llegó a empezar. */
  executeMs: number | null;
  /** Tiempo total dentro del proveedor (`durationMs` del resultado, sin la escritura de archivos). */
  sandboxMs: number;
  /** Borrado del directorio de trabajo. */
  cleanupMs: number;
  /** Escritura de la entrada en el log con cadena de hashes. */
  logMs: number;
  /** Total de `run()` hasta emitir la telemetría. */
  totalMs: number;
}

/**
 * Métricas de una ejecución. Solo metadatos: nunca el código, stdout, stderr,
 * nombres de archivo ni variables de entorno, que vienen del código no confiable.
 */
export interface RunTelemetry {
  logId: string;
  at: string;
  provider: ProviderName;
  mode: "code" | "test";
  language: Language;
  status: RunStatus;
  limitHit: LimitHit;
  exitCode: number | null;
  /** Bytes de stdout y stderr devueltos (tras quitar la marca de arranque). */
  stdoutBytes: number;
  stderrBytes: number;
  fileCount: number;
  limits: ResolvedLimits;
  phases: RunPhases;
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
  /** `performance.now()` al lanzar el proceso y al ver la marca de arranque, si se vio. */
  spawnedAt?: number;
  codeStartedAt?: number;
  endedAt?: number;
}

export interface SandboxProvider {
  readonly name: ProviderName;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
}
