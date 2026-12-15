// Los adaptadores de examples/ con un fetch simulado: no se llama a ninguna API real.
// Comprueban la forma de la petición, la lectura de la respuesta y que la API key
// solo viaja en la cabecera.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicAgent } from "../../examples/anthropic-agent.mjs";
import { OpenAIAgent } from "../../examples/openai-agent.mjs";

const KEY = "sk-test-clave-que-no-debe-filtrarse";
const turn = { instruction: "imprime 42", iteration: 1, language: "js", solutionFile: null };

function fakeFetch(responseBody, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { ok: status < 400, status, json: async () => responseBody };
  };
  return { fn, calls };
}

describe("examples/anthropic-agent.mjs", () => {
  test("arma la petición y devuelve el texto", async () => {
    const { fn, calls } = fakeFetch({ content: [{ type: "text", text: "```js\nconsole.log(42)\n```" }] });
    const agent = new AnthropicAgent({ apiKey: KEY, model: "modelo-x", fetch: fn });
    const reply = await agent.generate(turn, new AbortController().signal);
    assert.equal(reply, "```js\nconsole.log(42)\n```");
    assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
    assert.equal(calls[0].init.headers["x-api-key"], KEY);
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.model, "modelo-x");
    assert.match(body.system, /UNTRUSTED/);
    assert.ok(!calls[0].init.body.includes(KEY), "la API key no va en el cuerpo");
    assert.ok(!JSON.stringify(agent).includes(KEY), "la API key no es enumerable");
  });

  test("un error HTTP no expone la key", async () => {
    const { fn } = fakeFetch({}, 401);
    const agent = new AnthropicAgent({ apiKey: KEY, fetch: fn });
    await assert.rejects(agent.generate(turn, new AbortController().signal), (err) => !err.message.includes(KEY) && /401/.test(err.message));
  });

  test("sin API key no se construye", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      assert.throws(() => new AnthropicAgent(), /ANTHROPIC_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});

describe("examples/openai-agent.mjs", () => {
  test("arma la petición y devuelve el contenido", async () => {
    const { fn, calls } = fakeFetch({ choices: [{ message: { content: "```js\n1\n```" } }] });
    const agent = new OpenAIAgent({ apiKey: KEY, model: "modelo-y", baseUrl: "http://localhost:1234/v1", fetch: fn });
    assert.equal(await agent.generate(turn, new AbortController().signal), "```js\n1\n```");
    assert.equal(calls[0].url, "http://localhost:1234/v1/chat/completions");
    assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
    assert.ok(!calls[0].init.body.includes(KEY));
    assert.ok(!JSON.stringify(agent).includes(KEY));
  });

  test("exige modelo explícito", () => {
    const saved = process.env.OPENAI_MODEL;
    delete process.env.OPENAI_MODEL;
    try {
      assert.throws(() => new OpenAIAgent({ apiKey: KEY }), /OPENAI_MODEL/);
    } finally {
      if (saved !== undefined) process.env.OPENAI_MODEL = saved;
    }
  });
});
