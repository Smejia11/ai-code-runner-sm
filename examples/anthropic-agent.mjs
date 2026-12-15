// Adaptador de ejemplo para la API de mensajes de Anthropic, con fetch y sin SDK.
// No es parte del paquete publicado: cópialo y ajústalo a tu proyecto.
//
// La API key se lee en el proceso del orquestador y solo viaja en la cabecera
// de la petición. Nunca llega al prompt, al sandbox ni al log de auditoría.
import { buildPrompt } from "ai-code-runner-sm/agent";

export class AnthropicAgent {
  provider = "anthropic";

  /**
   * @param {{ apiKey?: string, model?: string, maxTokens?: number, baseUrl?: string, fetch?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.model = options.model ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
    this.maxTokens = options.maxTokens ?? 4096;
    this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
    this.#apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
    this.#fetch = options.fetch ?? fetch;
    if (!this.#apiKey) throw new Error("falta ANTHROPIC_API_KEY");
  }

  #apiKey;
  #fetch;

  async generate(turn, signal) {
    const { system, user } = buildPrompt(turn);
    const res = await this.#fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": this.#apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: this.maxTokens,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    // El mensaje de error no incluye cabeceras ni el cuerpo de la petición.
    if (!res.ok) throw new Error(`Anthropic API respondió ${res.status}`);
    const data = await res.json();
    return (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
  }
}
