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
  /**
   * Espera por un turno de arranque: a la vez arranca un sandbox por CPU. 0 en un proceso
   * caliente y en `e2b`. No cuenta para `timeoutMs` ni para `durationMs`.
   */
  queueMs: number;
  /**
   * Desde lanzar el proceso hasta que el código empieza (arranque de nono/microVM + Node).
   * En un proceso caliente, desde que el host da la orden. `null` si no llegó a empezar.
   */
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
  /** true si corrió en un proceso precalentado de un pool (`createPool`). */
  warm: boolean;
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
  newDir: NewDir;
  /** Solo proveedores locales: avisa del proceso lanzado, para el registro de `ai-runner ps`. */
  onSpawn?: (proc: SpawnedProcess) => void;
}

export interface SpawnedProcess {
  /** undefined si no se pudo lanzar. */
  pid: number | undefined;
  /** Se llama cuando el código empieza a correr. */
  onStart: (() => void) | undefined;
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

/** Crea un directorio temporal privado; lo borra quien pidió el proceso, cuando termina. */
export type NewDir = (prefix: string) => Promise<string>;

export interface LaunchRequest {
  workdir: string;
  env: Record<string, string>;
  /** Argumentos de `node` (ver buildNodeArgs y buildWarmNodeArgs). */
  nodeArgs: string[];
  newDir: NewDir;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface SandboxProvider {
  readonly name: ProviderName;
  execute(req: ExecutionRequest): Promise<ExecutionOutcome>;
  /** Solo los proveedores locales: permite lanzar el proceso antes de tener el código (pool). */
  launchSpec?(req: LaunchRequest): Promise<LaunchSpec>;
}

/** Opciones de `createPool`. Lo que se fija al lanzar un proceso es común a todo el pool. */
export interface PoolOptions {
  /** Solo proveedores locales: "nono", o "local-unsafe" en desarrollo. */
  provider: Exclude<ProviderName, "e2b">;
  allowUnsafe?: boolean;
  /** Procesos calientes que se mantienen listos. Entre 1 y 32; por defecto 2. */
  size?: number;
  /**
   * Tras este tiempo sin ejecuciones, los procesos en espera se terminan y no se reponen
   * hasta la siguiente ejecución. Entre 1000 y 2^31 - 1 ms; por defecto 60 000.
   */
  idleMs?: number;
  /** Heap de V8 de cada proceso (se fija al lanzarlo). Por defecto el de DEFAULT_LIMITS. */
  memoryMb?: number;
  /** Variables de entorno de cada proceso (se fijan al lanzarlo). */
  env?: Record<string, string>;
  /** Igual que en `run()`: solo para tests de defensa en profundidad. */
  layers?: { nodePermission?: boolean };
}

/** Opciones de `pool.run()`: las de `run()` salvo el proveedor y las capas, que son del pool. */
export type PoolRunOptions = Omit<RunOptions, "provider" | "allowUnsafe" | "layers">;

export interface PoolStats {
  size: number;
  /** Procesos listos esperando una orden. */
  idle: number;
  /** Procesos lanzados que todavía no avisaron que están listos. */
  starting: number;
  /** Ejecuciones en curso (calientes o en frío). */
  running: number;
  warmRuns: number;
  coldRuns: number;
  /** Procesos calientes lanzados desde que se creó el pool. */
  spawned: number;
  /** Procesos calientes que terminaron antes de usarse. */
  spawnFailures: number;
  /** Tras varios fallos seguidos de arranque, el pool deja de lanzar procesos y todo va en frío. */
  degraded: boolean;
  closed: boolean;
}

export interface Pool {
  /** Como `run()`: usa un proceso caliente si la configuración coincide, si no, en frío. */
  run(opts: PoolRunOptions): Promise<RunResult>;
  stats(): PoolStats;
  /** Termina los procesos en espera, espera las ejecuciones en curso y libera todo. Idempotente. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
