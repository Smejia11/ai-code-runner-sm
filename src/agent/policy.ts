import { basename } from "node:path";
import { resolveLimits, TEST_FILE } from "../validate.js";
import { compileSchema } from "./capabilities/schema.js";
import type { AgentPolicy, CapabilityDefinition, ResolvedCapability, ResolvedPolicy } from "./types.js";

/** Rango permitido (inclusive) de cada número de la política. */
export const POLICY_BOUNDS = {
  maxIterations: [1, 20],
  maxTotalMs: [1_000, 3_600_000],
  maxCodeBytes: [1, 1_048_576],
  maxFeedbackBytes: [256, 65_536],
  agentTimeoutMs: [1_000, 600_000],
  maxCapabilityCalls: [0, 100],
} as const;

/** Rango (inclusive) de los números de cada capacidad. */
export const CAPABILITY_BOUNDS = {
  maxCalls: [1, 100],
  timeoutMs: [100, 120_000],
  maxResultBytes: [1, 1_048_576],
} as const;

export const CAPABILITY_DEFAULTS = { maxCalls: 5, timeoutMs: 10_000, maxResultBytes: 64 * 1024 };

const CAPABILITY_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const MAX_CAPABILITIES = 32;

type PolicyNumber = keyof typeof POLICY_BOUNDS;

export const POLICY_DEFAULTS: Record<PolicyNumber, number> = {
  maxIterations: 5,
  maxTotalMs: 300_000,
  maxCodeBytes: 64 * 1024,
  maxFeedbackBytes: 4 * 1024,
  agentTimeoutMs: 120_000,
  maxCapabilityCalls: 10,
};

const boundedInt = (value: unknown, [min, max]: readonly [number, number], where: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${where} debe ser un entero entre ${min} y ${max} (recibido: ${String(value)})`);
  }
  return value;
};

function resolveCapability(def: CapabilityDefinition, i: number): ResolvedCapability {
  const where = `policy.capabilities[${i}]`;
  if (def === null || typeof def !== "object") throw new TypeError(`${where} debe ser un objeto`);
  if (typeof def.name !== "string" || def.name.length > 64 || !CAPABILITY_NAME.test(def.name)) {
    throw new TypeError(`${where}.name debe ser como "files.read" (minúsculas, dígitos, "_" y puntos; máx. 64)`);
  }
  if (typeof def.description !== "string" || def.description.trim() === "" || def.description.length > 1000) {
    throw new TypeError(`${where}.description debe ser un string de 1 a 1000 caracteres`);
  }
  if (typeof def.handler !== "function") throw new TypeError(`${where}.handler debe ser una función`);
  const compiled = compileSchema(def.parameters, `${where}.parameters`);
  const traits = def.traits ?? {};
  if (traits === null || typeof traits !== "object") throw new TypeError(`${where}.traits debe ser un objeto`);
  for (const [k, v] of Object.entries(traits)) {
    if (!["privateData", "untrustedContent", "egress"].includes(k) || typeof v !== "boolean") throw new TypeError(`${where}.traits.${k} no es válido`);
  }
  if (def.requiresApproval !== undefined && typeof def.requiresApproval !== "boolean") throw new TypeError(`${where}.requiresApproval debe ser boolean`);
  return Object.freeze({
    name: def.name,
    description: def.description,
    // Copia profunda del esquema: cambiar el original después no tiene efecto.
    parameters: Object.freeze(structuredClone(def.parameters)),
    compiled,
    handler: def.handler,
    maxCalls: def.maxCalls === undefined ? CAPABILITY_DEFAULTS.maxCalls : boundedInt(def.maxCalls, CAPABILITY_BOUNDS.maxCalls, `${where}.maxCalls`),
    timeoutMs: def.timeoutMs === undefined ? CAPABILITY_DEFAULTS.timeoutMs : boundedInt(def.timeoutMs, CAPABILITY_BOUNDS.timeoutMs, `${where}.timeoutMs`),
    maxResultBytes:
      def.maxResultBytes === undefined ? CAPABILITY_DEFAULTS.maxResultBytes : boundedInt(def.maxResultBytes, CAPABILITY_BOUNDS.maxResultBytes, `${where}.maxResultBytes`),
    requiresApproval: def.requiresApproval === true,
    traits: Object.freeze({ privateData: traits.privateData === true, untrustedContent: traits.untrustedContent === true, egress: traits.egress === true }),
  });
}

/**
 * Regla de la tríada letal: datos privados + contenido no confiable + salida de
 * datos permiten que un tercero, a través del contenido que el modelo lee, lo
 * lleve a sacar datos privados. Esa combinación se rechaza salvo opt-in explícito.
 */
export function hasLethalTrifecta(capabilities: readonly { traits: Readonly<Required<CapabilityDefinition>["traits"]> }[]): boolean {
  const any = (k: "privateData" | "untrustedContent" | "egress") => capabilities.some((c) => c.traits[k] === true);
  return any("privateData") && any("untrustedContent") && any("egress");
}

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

  if (policy.capabilities !== undefined && !Array.isArray(policy.capabilities)) throw new TypeError("policy.capabilities debe ser una lista");
  const defs = policy.capabilities ?? [];
  if (defs.length > MAX_CAPABILITIES) throw new TypeError(`policy.capabilities admite como máximo ${MAX_CAPABILITIES}`);
  const capabilities = defs.map(resolveCapability);
  const seen = new Set<string>();
  for (const c of capabilities) {
    if (seen.has(c.name)) throw new TypeError(`policy.capabilities: nombre repetido: ${c.name}`);
    seen.add(c.name);
  }
  if (policy.allowLethalTrifecta !== undefined && typeof policy.allowLethalTrifecta !== "boolean") throw new TypeError("policy.allowLethalTrifecta debe ser boolean");
  const allowLethalTrifecta = policy.allowLethalTrifecta === true;
  if (hasLethalTrifecta(capabilities) && !allowLethalTrifecta) {
    throw new TypeError(
      "policy.capabilities junta datos privados, contenido no confiable y salida de datos (tríada letal): " +
        "un tercero podría llevar al modelo a sacar datos privados. Sepáralas en tareas distintas o pasa allowLethalTrifecta: true si es una decisión consciente.",
    );
  }

  return Object.freeze({
    provider: policy.provider,
    language,
    limits: Object.freeze(resolveLimits(policy.limits)),
    ...numbers,
    env: Object.freeze(env),
    acceptanceTests,
    capabilities: Object.freeze(capabilities),
    allowLethalTrifecta,
  });
}
