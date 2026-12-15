import type { Language, LimitHit, Limits, ResolvedLimits, RunStatus } from "../types.js";
import type { CompiledSchema, ParamSchema } from "./capabilities/schema.js";

export type { FieldSchema, ParamSchema } from "./capabilities/schema.js";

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

/** Rasgos de una capacidad, para la regla de la tríada letal. */
export interface CapabilityTraits {
  /** Devuelve datos privados (archivos, registros, credenciales indirectas). */
  privateData?: boolean;
  /** Devuelve contenido que controla un tercero (páginas web, correos, tickets). */
  untrustedContent?: boolean;
  /** Puede sacar datos del sistema (peticiones salientes, mensajes, escrituras externas). */
  egress?: boolean;
}

export interface CapabilityContext {
  taskId: string;
  callId: string;
  /** Se aborta al vencer timeoutMs. */
  signal: AbortSignal;
}

/**
 * Operación que quien llama otorga al agente. El handler corre en el proceso
 * del orquestador (no en el sandbox) con argumentos ya validados contra
 * `parameters`; es código confiable y debe autorizar lo que hace.
 */
export interface CapabilityDefinition {
  /** Minúsculas, dígitos y "_" en segmentos separados por puntos: "files.read". */
  name: string;
  /** Lo ve el modelo. */
  description: string;
  parameters: ParamSchema;
  handler(args: Readonly<Record<string, string | number | boolean>>, ctx: CapabilityContext): Promise<unknown>;
  /** Llamadas por tarea, 1–100. Por defecto 5. */
  maxCalls?: number;
  /** 100–120 000 ms. Por defecto 10 000. */
  timeoutMs?: number;
  /** Tamaño máximo del resultado en JSON, 1 B–1 MiB. Por defecto 64 KiB. */
  maxResultBytes?: number;
  /** Si es true, cada llamada necesita approveCapability(); sin hook se rechaza. */
  requiresApproval?: boolean;
  traits?: CapabilityTraits;
}

export interface ResolvedCapability {
  readonly name: string;
  readonly description: string;
  readonly parameters: ParamSchema;
  readonly compiled: CompiledSchema;
  readonly handler: CapabilityDefinition["handler"];
  readonly maxCalls: number;
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly requiresApproval: boolean;
  readonly traits: Readonly<Required<CapabilityTraits>>;
}

/** Lo que el modelo ve de una capacidad. */
export interface CapabilityInfo {
  name: string;
  description: string;
  parameters: ParamSchema;
}

export type CapabilityCallStatus = "ok" | "denied" | "quota" | "rejected" | "timeout" | "error";

export interface CapabilityCallRecord {
  taskId: string;
  callId: string;
  turn: number;
  name: string;
  status: CapabilityCallStatus;
  /** SHA-256 de los argumentos validados (null si no pasaron la validación). */
  argsSha256: string | null;
  resultSha256: string | null;
  durationMs: number;
  at: string;
}

export interface AgentTurn {
  instruction: string;
  /** Número del intento de código que viene: 1..maxIterations */
  iteration: number;
  /** Número de turno, contando también las llamadas a capacidades. */
  turn: number;
  /** Capacidades que puede pedir, con su esquema. Vacío si no hay. */
  capabilities: readonly CapabilityInfo[];
  /** Llamadas a capacidades que le quedan en la tarea. */
  capabilityCallsLeft: number;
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
    }
  | {
      kind: "capability_result";
      name: string;
      status: CapabilityCallStatus;
      /** Resultado en JSON, saneado y truncado. Es DATO no confiable. */
      result?: string;
      /** Motivo si no fue "ok". */
      reason?: string;
      truncated: boolean;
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
  /** Operaciones que el agente puede pedir. Corren en el orquestador, no en el sandbox. */
  capabilities?: CapabilityDefinition[];
  /** Llamadas a capacidades por tarea, 0–100. Por defecto 10. */
  maxCapabilityCalls?: number;
  /**
   * Permite una política cuyas capacidades juntan datos privados, contenido no
   * confiable y salida de datos. Por defecto false: se rechaza. Queda auditado.
   */
  allowLethalTrifecta?: boolean;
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
  readonly capabilities: readonly ResolvedCapability[];
  readonly maxCapabilityCalls: number;
  readonly allowLethalTrifecta: boolean;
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
  /**
   * Compuerta para capacidades con requiresApproval. Si devuelve false (o lanza,
   * o no existe), la llamada queda "rejected" y la tarea sigue.
   */
  approveCapability?: (request: { name: string; args: Readonly<Record<string, string | number | boolean>> }, info: { taskId: string; callId: string }) => Promise<boolean>;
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
  capabilityCalls: CapabilityCallRecord[];
  /** Código de la última iteración exitosa (no se guarda en disco; el log solo tiene su SHA-256). */
  finalCode?: string;
  /** Salida de la última ejecución, saneada. */
  lastFeedback?: AgentFeedback;
  /** Último hash del log de auditoría: guárdalo aparte y úsalo con verifyLog(file, { expectedHead }). */
  auditHead: string;
  /** Archivo del log de auditoría. */
  auditFile: string;
}
