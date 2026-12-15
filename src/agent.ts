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
export type { ScriptedStep } from "./agent/agents/scripted.js";
export type {
  AgentFeedback,
  AgentPolicy,
  AgentTaskOptions,
  AgentTaskResult,
  AgentTurn,
  ApprovalInfo,
  CodeAgent,
  IterationRecord,
  ResolvedPolicy,
  TaskStatus,
} from "./agent/types.js";
