// Demo: un modelo escribe una función, tus tests de aceptación la validan y el
// orquestador itera hasta que pasen. Todo el código generado corre en nono.
//
//   ANTHROPIC_API_KEY=... node examples/agent-demo.mjs
//   OPENAI_API_KEY=... OPENAI_MODEL=... node examples/agent-demo.mjs openai
import { runAgentTask } from "ai-code-runner-sm/agent";
import { AnthropicAgent } from "./anthropic-agent.mjs";
import { OpenAIAgent } from "./openai-agent.mjs";

const agent = process.argv[2] === "openai" ? new OpenAIAgent() : new AnthropicAgent();

// Los tests los escribes tú: el agente no los ve ni los puede cambiar.
const acceptanceTests = {
  "slugify.test.mjs": `
    import { test } from "node:test";
    import assert from "node:assert/strict";
    import { slugify } from "./solution.mjs";
    test("minúsculas y guiones", () => assert.equal(slugify("Hola Mundo"), "hola-mundo"));
    test("quita tildes", () => assert.equal(slugify("Canción Ñandú"), "cancion-nandu"));
    test("sin guiones repetidos ni en los bordes", () => assert.equal(slugify("  a -- b  "), "a-b"));
  `,
};

const result = await runAgentTask({
  instruction: "Exporta una función slugify(texto) que convierta un título en un slug para URL.",
  agent,
  policy: {
    provider: "nono",
    maxIterations: 4,
    limits: { timeoutMs: 5_000, memoryMb: 128, maxOutputBytes: 100_000 },
    acceptanceTests,
  },
});

console.log(`estado: ${result.status} en ${result.iterations.length} iteración(es)`);
for (const it of result.iterations) console.log(`  #${it.iteration} ${it.status} sha256=${it.codeSha256?.slice(0, 12) ?? "-"}`);
if (result.finalCode) console.log("\n" + result.finalCode);
// Guarda result.auditHead fuera del alcance del agente para verificar el log después.
console.log(`\nauditHead: ${result.auditHead}`);
