// Adaptador de ejemplo para APIs compatibles con Chat Completions de OpenAI,
// con fetch y sin SDK. No es parte del paquete publicado.
//
// baseUrl permite usar otros servicios compatibles (por ejemplo un modelo local).
// La API key solo viaja en la cabecera Authorization.
import { buildPrompt } from "ai-code-runner-sm/agent";

export class OpenAIAgent {
  provider = "openai";

  /**
   * @param {{ apiKey?: string, model?: string, baseUrl?: string, fetch?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.model = options.model ?? process.env.OPENAI_MODEL ?? "";
    this.baseUrl = options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
    this.#apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.#fetch = options.fetch ?? fetch;
    if (!this.model) throw new Error("indica el modelo con OPENAI_MODEL o la opción model");
    if (!this.#apiKey) throw new Error("falta OPENAI_API_KEY");
  }

  #apiKey;
  #fetch;

  async generate(turn, signal) {
    const { system, user } = buildPrompt(turn);
    const res = await this.#fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#apiKey}` },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`API de chat respondió ${res.status}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content ?? "";
  }
}
