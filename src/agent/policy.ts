import { basename } from "node:path";
import { resolveLimits, TEST_FILE } from "../validate.js";
import type { AgentPolicy, ResolvedPolicy } from "./types.js";

/** Rango permitido (inclusive) de cada número de la política. */
export const POLICY_BOUNDS = {
  maxIterations: [1, 20],
  maxTotalMs: [1_000, 3_600_000],
  maxCodeBytes: [1, 1_048_576],
  maxFeedbackBytes: [256, 65_536],
  agentTimeoutMs: [1_000, 600_000],
} as const;

type PolicyNumber = keyof typeof POLICY_BOUNDS;

export const POLICY_DEFAULTS: Record<PolicyNumber, number> = {
  maxIterations: 5,
  maxTotalMs: 300_000,
  maxCodeBytes: 64 * 1024,
  maxFeedbackBytes: 4 * 1024,
  agentTimeoutMs: 120_000,
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Variables que podrían cambiar cómo arranca `node` o dónde busca binarios.
 * Las pone el runner; la política no puede pasarlas al código.
 */
const RESERVED_ENV = /^(?:PATH|HOME|NODE_.*|LD_.*|DYLD_.*)$/i;

/**
 * Valida la política, completa los valores por defecto y la congela.
 * Cualquier valor fuera de rango o desconocido lanza `TypeError`: la tarea no empieza.
 */
export function resolvePolicy(policy: AgentPolicy): ResolvedPolicy {
  if (policy === null || typeof policy !== "object") throw new TypeError("policy debe ser un objeto");
  if (policy.provider !== "nono" && policy.provider !== "e2b") {
    throw new TypeError(`policy.provider debe ser "nono" o "e2b" (recibido: ${String(policy.provider)}); local-unsafe no se admite con agentes`);
  }
  const language = policy.language ?? "js";
  if (language !== "js" && language !== "ts") throw new TypeError(`policy.language debe ser "js" o "ts"`);

  const numbers = { ...POLICY_DEFAULTS };
  for (const key of Object.keys(POLICY_BOUNDS) as PolicyNumber[]) {
    const value: unknown = policy[key];
    if (value === undefined) continue;
    const [min, max] = POLICY_BOUNDS[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`policy.${key} debe ser un entero entre ${min} y ${max} (recibido: ${String(value)})`);
    }
    numbers[key] = value;
  }

  const env: Record<string, string> = {};
  if (policy.env !== undefined) {
    if (policy.env === null || typeof policy.env !== "object") throw new TypeError("policy.env debe ser un objeto");
    for (const [name, value] of Object.entries(policy.env)) {
      if (!ENV_NAME.test(name) || RESERVED_ENV.test(name)) throw new TypeError(`policy.env: variable no permitida: ${name}`);
      if (typeof value !== "string" || value.includes("\0")) throw new TypeError(`policy.env.${name} debe ser un string sin NUL`);
      env[name] = value;
    }
  }

  let acceptanceTests: Record<string, string> | null = null;
  if (policy.acceptanceTests !== undefined) {
    if (policy.acceptanceTests === null || typeof policy.acceptanceTests !== "object") throw new TypeError("policy.acceptanceTests debe ser un objeto");
    const names = Object.keys(policy.acceptanceTests);
    if (names.length === 0) throw new TypeError("policy.acceptanceTests está vacío");
    acceptanceTests = {};
    for (const name of names) {
      const content: unknown = policy.acceptanceTests[name];
      if (basename(name) !== name || !TEST_FILE.test(name)) throw new TypeError(`policy.acceptanceTests: nombre inválido: ${name}`);
      if (typeof content !== "string") throw new TypeError(`policy.acceptanceTests["${name}"] debe ser un string`);
      acceptanceTests[name] = content;
    }
    Object.freeze(acceptanceTests);
  }

  return Object.freeze({
    provider: policy.provider,
    language,
    limits: Object.freeze(resolveLimits(policy.limits)),
    ...numbers,
    env: Object.freeze(env),
    acceptanceTests,
  });
}
