// Integración: el ciclo completo con ScriptedAgent y el sandbox nono.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyLog } from "../../dist/index.js";
import { AUDIT_FILE, getTaskHistory, runAgentTask, ScriptedAgent } from "../../dist/agent.js";
import { nonoSkip, tempLogDir } from "../helpers.mjs";

const js = (code) => "```js\n" + code + "\n```";
const policy = (extra = {}) => ({ provider: "nono", limits: { timeoutMs: 10_000 }, ...extra });

const SUMA_TEST = `
import { test } from "node:test";
import assert from "node:assert/strict";
import { suma } from "./solution.mjs";
test("suma enteros", () => assert.equal(suma(2, 3), 5));
test("suma negativos", () => assert.equal(suma(-2, -3), -5));
`;

describe("ciclo del agente dentro del sandbox nono", { skip: nonoSkip }, () => {
  test("genera, falla, recibe el error, corrige y termina", async () => {
    const logDir = tempLogDir();
    const agent = new ScriptedAgent([
      js("throw new Error('falta implementar')"),
      (turn) => {
        assert.equal(turn.previous.kind, "execution");
        assert.equal(turn.previous.status, "failed");
        assert.match(turn.previous.stderr, /falta implementar/);
        return js("console.log(21 * 2)");
      },
    ]);
    const r = await runAgentTask({ instruction: "imprime 42", agent, policy: policy(), logDir });

    assert.equal(r.status, "succeeded");
    assert.equal(r.iterations.length, 2);
    assert.equal(r.iterations[0].status, "failed");
    assert.equal(r.iterations[1].status, "ok");
    assert.equal(r.iterations[0].parentExecutionId, null);
    assert.equal(r.iterations[1].parentExecutionId, r.iterations[0].executionId);
    assert.notEqual(r.iterations[0].codeSha256, r.iterations[1].codeSha256);
    assert.equal(r.finalCode, "console.log(21 * 2)");
    assert.equal(r.lastFeedback.stdout.trim(), "42");

    // Auditoría íntegra, anclada al último hash, y con el historial de la tarea.
    assert.equal(verifyLog(r.auditFile, { expectedHead: r.auditHead }).valid, true);
    assert.deepEqual(getTaskHistory(logDir, r.taskId, { expectedHead: r.auditHead }), r.iterations);
    // Cada iteración corresponde a una ejecución real del runner.
    const runs = readFileSync(join(logDir, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).entry);
    assert.deepEqual(runs.map((e) => e.logId), r.iterations.map((i) => i.executionId));
    assert.ok(runs.every((e) => e.provider === "nono"));
  });

  test("tests de aceptación del usuario: el código se corrige hasta pasarlos", async () => {
    const agent = new ScriptedAgent([
      (turn) => {
        assert.equal(turn.solutionFile, "solution.mjs");
        return js("export const suma = (a, b) => a - b;");
      },
      (turn) => {
        assert.match(turn.previous.stdout, /not ok \d+ - suma enteros/);
        return js("export const suma = (a, b) => a + b;");
      },
    ]);
    const r = await runAgentTask({ instruction: "exporta suma(a, b)", agent, policy: policy({ acceptanceTests: { "suma.test.mjs": SUMA_TEST } }), logDir: tempLogDir() });
    assert.equal(r.status, "succeeded");
    assert.deepEqual(r.iterations.map((i) => i.status), ["failed", "ok"]);
  });

  test("tests de aceptación en TypeScript", async () => {
    const agent = new ScriptedAgent([js("export const suma = (a: number, b: number): number => a + b;")]);
    const tests = { "suma.test.mjs": SUMA_TEST.replace("./solution.mjs", "./solution.ts") };
    const r = await runAgentTask({ instruction: "exporta suma", agent, policy: policy({ language: "ts", acceptanceTests: tests }), logDir: tempLogDir() });
    assert.equal(r.status, "succeeded", JSON.stringify(r.lastFeedback));
  });

  test("respeta maxIterations", async () => {
    const agent = new ScriptedAgent([js("process.exit(1)"), js("process.exit(2)"), js("process.exit(3)"), js("console.log('nunca')")]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy({ maxIterations: 3 }), logDir: tempLogDir() });
    assert.equal(r.status, "max_iterations");
    assert.equal(r.iterations.length, 3);
    assert.equal(agent.turns.length, 3);
  });

  test("corta si el agente repite el mismo código", async () => {
    const agent = new ScriptedAgent([js("process.exit(1)"), js("process.exit(1)")]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy(), logDir: tempLogDir() });
    assert.equal(r.status, "no_progress");
    assert.equal(r.iterations.length, 1);
  });

  test("una respuesta sin código cuenta como iteración y se le explica al agente", async () => {
    const agent = new ScriptedAgent([
      "No puedo hacerlo",
      (turn) => {
        assert.equal(turn.previous.kind, "invalid_response");
        assert.match(turn.previous.reason, /bloque de código/);
        return js("console.log('ok')");
      },
    ]);
    const logDir = tempLogDir();
    const r = await runAgentTask({ instruction: "x", agent, policy: policy(), logDir });
    assert.equal(r.status, "succeeded");
    assert.deepEqual(r.iterations.map((i) => i.status), ["invalid_response", "ok"]);
    assert.equal(getTaskHistory(logDir, r.taskId)[0].executionId, null);
  });

  test("timeout: se le informa al agente el límite alcanzado", async () => {
    const agent = new ScriptedAgent([
      js("while (true) {}"),
      (turn) => {
        assert.equal(turn.previous.status, "timeout");
        assert.equal(turn.previous.limitHit, "time");
        return js("console.log('rápido')");
      },
    ]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy({ limits: { timeoutMs: 1_000 } }), logDir: tempLogDir() });
    assert.equal(r.status, "succeeded");
  });

  test("memoria: se le informa al agente el límite alcanzado", async () => {
    const agent = new ScriptedAgent([js("const a = []; while (true) a.push(new Array(1e6).fill(1));")]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy({ maxIterations: 1, limits: { memoryMb: 32, timeoutMs: 15_000 } }), logDir: tempLogDir() });
    assert.equal(r.status, "max_iterations");
    assert.equal(r.iterations[0].status, "resource_limit");
    assert.equal(r.iterations[0].limitHit, "memory");
  });

  test("salida: se corta y lo que vuelve al agente está truncado", async () => {
    const agent = new ScriptedAgent([js("for (;;) process.stdout.write('x'.repeat(1e4));")]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy({ maxIterations: 1, maxFeedbackBytes: 256, limits: { maxOutputBytes: 50_000 } }), logDir: tempLogDir() });
    assert.equal(r.iterations[0].status, "resource_limit");
    assert.equal(r.iterations[0].limitHit, "output");
    assert.ok(Buffer.byteLength(r.lastFeedback.stdout) < 400);
  });

  test("maxTotalMs acota la tarea completa", async () => {
    const agent = new ScriptedAgent([js("while (true) {}"), js("while (1) {}")]);
    const started = Date.now();
    const r = await runAgentTask({ instruction: "x", agent, policy: policy({ maxTotalMs: 1_500 }), logDir: tempLogDir() });
    assert.equal(r.status, "timeout");
    assert.ok(Date.now() - started < 6_000);
  });

  test("compuerta humana: si no aprueba, no se ejecuta nada", async () => {
    for (const approve of [async () => false, async () => { throw new Error("caído"); }, async () => "sí"]) {
      const logDir = tempLogDir();
      const agent = new ScriptedAgent([js("console.log(1)")]);
      const r = await runAgentTask({ instruction: "x", agent, policy: policy(), logDir, approve });
      assert.equal(r.status, "rejected");
      assert.equal(existsSync(join(logDir, "runs.jsonl")), false);
    }
  });

  test("la compuerta recibe el código y su hash", async () => {
    let seen;
    const agent = new ScriptedAgent([js("console.log(1)")]);
    const r = await runAgentTask({ instruction: "x", agent, policy: policy(), logDir: tempLogDir(), approve: async (code, info) => ((seen = { code, info }), true) });
    assert.equal(r.status, "succeeded");
    assert.equal(seen.code, "console.log(1)");
    assert.equal(seen.info.codeSha256, r.iterations[0].codeSha256);
  });
});

describe("ciclo del agente: fallos del proveedor de sandbox", () => {
  test("e2b sin credenciales termina en sandbox_error sin reintentar", { skip: process.env.E2B_API_KEY ? "hay E2B_API_KEY" : false }, async () => {
    const agent = new ScriptedAgent([js("console.log(1)"), js("console.log(2)")]);
    const logDir = tempLogDir();
    const r = await runAgentTask({ instruction: "x", agent, policy: { provider: "e2b" }, logDir });
    assert.equal(r.status, "sandbox_error");
    assert.equal(agent.turns.length, 1);
    assert.equal(verifyLog(join(logDir, AUDIT_FILE)).valid, true);
  });
});
