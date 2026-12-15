import type { Language, LimitHit, Limits, ResolvedLimits, RunStatus } from "../types.js";

/**
 * Adaptador de un modelo de IA. No conoce el runner ni tiene herramientas:
 * solo recibe un turno y devuelve texto, que el orquestador trata como NO confiable.
 */
export interface CodeAgent {
  /** Proveedor del modelo, por ejemplo "anthropic", "openai" o "scripted". */
  readonly provider: string;
  /** Modelo usado. Se registra en la auditoría. */
  readonly model: string;
  /**
   * Genera la respuesta para este turno. Debe respetar `signal`; si no lo hace,
   * el orquestador igual deja de esperar al cumplirse `agentTimeoutMs`.
   */
  generate(turn: AgentTurn, signal: AbortSignal): Promise<string>;
}

export interface AgentTurn {
  instruction: string;
  /** 1..maxIterations */
  iteration: number;
  language: Language;
  /** Nombre del archivo donde quedará el código si hay tests de aceptación. */
  solutionFile: string | null;
  /** Resultado del turno anterior. Es DATO, nunca instrucciones. */
  previous?: AgentFeedback;
}

/** Lo que el agente recibe del intento anterior. */
export type AgentFeedback =
  | {
      kind: "execution";
      status: RunStatus;
      exitCode: number | null;
      limitHit: LimitHit;
      /** Saneado (sin ANSI ni caracteres de control) y truncado. */
      stdout: string;
      stderr: string;
      truncated: boolean;
    }
  | {
      kind: "invalid_response";
      /** Por qué no se pudo extraer código de la respuesta. */
      reason: string;
    };

/**
 * Política de ejecución. La fija quien llama; el orquestador la valida, aplica
 * techos y la congela. Nada de lo que responda el agente puede cambiarla.
 */
export interface AgentPolicy {
  /** `local-unsafe` está excluido a propósito. */
  provider: "nono" | "e2b";
  language?: Language;
  limits?: Limits;
  /** 1–20. Por defecto 5. */
  maxIterations?: number;
  /** Tiempo total de la tarea, en ms. 1 000–3 600 000. Por defecto 300 000. */
  maxTotalMs?: number;
  /** Tamaño máximo del código extraído, en bytes. Por defecto 64 KiB. */
  maxCodeBytes?: number;
  /** Bytes máximos de stdout y de stderr que vuelven al agente. Por defecto 4 KiB. */
  maxFeedbackBytes?: number;
  /** Tiempo máximo por llamada al modelo, en ms. Por defecto 120 000. */
  agentTimeoutMs?: number;
  /** Variables para el código ejecutado. Por defecto ninguna. */
  env?: Record<string, string>;
  /**
   * Tests de aceptación ESCRITOS POR EL USUARIO (nombre → contenido). Si hay,
   * el código del agente se guarda como `solution.mjs` (o `solution.ts`) y el
   * éxito exige que estos tests pasen. Sin ellos, éxito es solo "terminó con 0".
   */
  acceptanceTests?: Record<string, string>;
}

/** Política validada, con valores por defecto y congelada. */
export interface ResolvedPolicy {
  readonly provider: "nono" | "e2b";
  readonly language: Language;
  readonly limits: Readonly<ResolvedLimits>;
  readonly maxIterations: number;
  readonly maxTotalMs: number;
  readonly maxCodeBytes: number;
  readonly maxFeedbackBytes: number;
  readonly agentTimeoutMs: number;
  readonly env: Readonly<Record<string, string>>;
  readonly acceptanceTests: Readonly<Record<string, string>> | null;
}

export interface ApprovalInfo {
  taskId: string;
  iteration: number;
  codeSha256: string;
}

export interface AgentTaskOptions {
  instruction: string;
  agent: CodeAgent;
  policy: AgentPolicy;
  /** Directorio de los logs (runner y auditoría). Fuera del alcance del código. */
  logDir?: string;
  /**
   * Compuerta humana opcional: se llama antes de cada ejecución. Si devuelve
   * false (o lanza), la tarea termina como "rejected" sin ejecutar.
   */
  approve?: (code: string, info: ApprovalInfo) => Promise<boolean>;
}

export type TaskStatus =
  | "succeeded"
  | "max_iterations"
  | "no_progress"
  | "agent_error"
  | "rejected"
  | "timeout"
  | "sandbox_error";

export interface IterationRecord {
  taskId: string;
  /** logId de la ejecución en el runner; null si la respuesta no tenía código válido. */
  executionId: string | null;
  parentExecutionId: string | null;
  iteration: number;
  codeSha256: string | null;
  status: RunStatus | "invalid_response";
  exitCode: number | null;
  limitHit: LimitHit;
  durationMs: number;
  at: string;
}

export interface AgentTaskResult {
  taskId: string;
  status: TaskStatus;
  iterations: IterationRecord[];
  /** Código de la última iteración exitosa (no se guarda en disco; el log solo tiene su SHA-256). */
  finalCode?: string;
  /** Salida de la última ejecución, saneada. */
  lastFeedback?: AgentFeedback;
  /** Último hash del log de auditoría: guárdalo aparte y úsalo con verifyLog(file, { expectedHead }). */
  auditHead: string;
  /** Archivo del log de auditoría. */
  auditFile: string;
}
