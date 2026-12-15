import type { AgentTurn, CodeAgent } from "../types.js";

export type ScriptedStep = string | ((turn: AgentTurn, signal: AbortSignal) => string | Promise<string>);

/**
 * Agente determinista: devuelve las respuestas en orden. Sirve para tests y
 * demos sin llamar a ningún modelo. Si se acaban las respuestas, lanza.
 */
export class ScriptedAgent implements CodeAgent {
  readonly provider: string;
  readonly model: string;
  readonly turns: AgentTurn[] = [];
  #steps: ScriptedStep[];

  constructor(steps: ScriptedStep[], options: { provider?: string; model?: string } = {}) {
    this.#steps = [...steps];
    this.provider = options.provider ?? "scripted";
    this.model = options.model ?? "scripted";
  }

  async generate(turn: AgentTurn, signal: AbortSignal): Promise<string> {
    this.turns.push(structuredClone(turn));
    const step = this.#steps.shift();
    if (step === undefined) throw new Error("ScriptedAgent: no quedan respuestas");
    return typeof step === "string" ? step : step(turn, signal);
  }
}
