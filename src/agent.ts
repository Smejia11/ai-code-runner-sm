// Punto de entrada "ai-code-runner-sm/agent": ciclo de agentes de IA sobre run().
export { runAgentTask } from "./agent/orchestrator.js";
export { getTaskHistory } from "./agent/history.js";
export type { HistoryOptions } from "./agent/history.js";
export { resolvePolicy, POLICY_BOUNDS, POLICY_DEFAULTS } from "./agent/policy.js";
export { extractCode } from "./agent/extract.js";
export type { ExtractResult } from "./agent/extract.js";
export { sanitizeOutput, fenceUntrusted } from "./agent/feedback.js";
export { buildPrompt } from "./agent/prompt.js";
export type { AgentPrompt } from "./agent/prompt.js";
export { AUDIT_FILE } from "./agent/audit.js";
export { ScriptedAgent } from "./agent/agents/scripted.js";
export { CapabilityError } from "./agent/capabilities/execute.js";
export { readFiles } from "./agent/capabilities/read-files.js";
export type { ReadFilesOptions } from "./agent/capabilities/read-files.js";
export { httpGet } from "./agent/capabilities/http-get.js";
export type { HttpGetOptions } from "./agent/capabilities/http-get.js";
export { compileSchema, validateArgs } from "./agent/capabilities/schema.js";
export type { ValidationResult } from "./agent/capabilities/schema.js";
export { CAPABILITY_BOUNDS, CAPABILITY_DEFAULTS, hasLethalTrifecta } from "./agent/policy.js";
export { CAPABILITY_RESULTS_FILE, MAX_CAPABILITY_RESULTS_BYTES } from "./agent/orchestrator.js";
export { parseReply, MAX_CAPABILITY_REQUEST_BYTES } from "./agent/extract.js";
export type { ParsedReply } from "./agent/extract.js";
export type { ScriptedStep } from "./agent/agents/scripted.js";
export type {
  AgentFeedback,
  AgentPolicy,
  AgentTaskOptions,
  AgentTaskResult,
  AgentTurn,
  ApprovalInfo,
  CapabilityCallRecord,
  CapabilityCallStatus,
  CapabilityContext,
  CapabilityDefinition,
  CapabilityInfo,
  CapabilityTraits,
  CodeAgent,
  FieldSchema,
  ParamSchema,
  IterationRecord,
  ResolvedPolicy,
  TaskStatus,
} from "./agent/types.js";
