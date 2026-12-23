// Telemetría de run(): métricas por fase, sin contenido de la ejecución.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { run } from "../dist/index.js";
import { SECRET_VALUE, nonoSkip, tempLogDir } from "./helpers.mjs";

const unsafe = (extra) => ({ provider: "local-unsafe", allowUnsafe: true, logDir: tempLogDir(), ...extra });

async function collect(opts) {
  const events = [];
  const result = await run({ ...opts, onTelemetry: (t) => events.push(t) });
  return { result, events };
}

function assertShape(t, result) {
  assert.equal(t.logId, result.logId);
  assert.equal(t.status, result.status);
  assert.equal(t.provider, result.provider);
  assert.equal(t.exitCode, result.exitCode);
  assert.equal(t.limitHit, result.limitHit);
  assert.equal(t.stdoutBytes, Buffer.byteLength(result.stdout));
  assert.equal(t.stderrBytes, Buffer.byteLength(result.stderr));
  for (const k of ["prepareMs", "queueMs", "sandboxMs", "cleanupMs", "logMs", "totalMs"]) {
    assert.ok(Number.isFinite(t.phases[k]) && t.phases[k] >= 0, `${k}=${t.phases[k]}`);
  }
  assert.ok(t.phases.totalMs >= t.phases.sandboxMs);
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.phases));
}

describe("telemetría", () => {
  test("emite un evento por ejecución con las fases y los mismos datos que el resultado", async () => {
    const { result, events } = await collect(unsafe({ code: "console.log('hola')" }));
    assert.equal(result.status, "ok");
    assert.equal(events.length, 1);
    const t = events[0];
    assertShape(t, result);
    assert.equal(t.mode, "code");
    assert.equal(t.language, "js");
    assert.ok(t.phases.bootMs !== null && t.phases.executeMs !== null);
    assert.ok(t.phases.bootMs + t.phases.executeMs <= t.phases.sandboxMs + 1);
  });

  test("reporta límites y timeouts, con executeMs aunque se mate el proceso", async () => {
    const { result, events } = await collect(unsafe({ code: "while(true){}", limits: { timeoutMs: 300 } }));
    assert.equal(result.status, "timeout");
    assertShape(events[0], result);
    assert.equal(events[0].limitHit, "time");
  });

  test("con muchas ejecuciones a la vez, la espera de turno va en queueMs y no en durationMs ni en el timeout", async () => {
    const n = availableParallelism() * 6;
    const code = "const t = Date.now(); while (Date.now() - t < 100);";
    const all = await Promise.all(Array.from({ length: n }, () => collect(unsafe({ code }))));
    for (const { result, events: [t] } of all) {
      assert.equal(result.status, "ok");
      assertShape(t, result);
      assert.ok(result.durationMs + t.phases.queueMs <= t.phases.totalMs + 5, JSON.stringify(t.phases));
    }
    assert.ok(all.some(({ events: [t] }) => t.phases.queueMs > 20), "alguna tuvo que esperar turno");
  });

  test("sin onTelemetry no cambia nada", async () => {
    const result = await run(unsafe({ code: "console.log(1)" }));
    assert.equal(result.status, "ok");
    assert.deepEqual(result.warnings.filter((w) => w.includes("telemetría")), []);
  });

  test("un callback que lanza no altera el resultado; queda como warning", async () => {
    const result = await run(unsafe({ code: "console.log(1)", onTelemetry: () => { throw new Error("boom"); } }));
    assert.equal(result.status, "ok");
    assert.equal(result.stdout, "1\n");
    assert.ok(result.warnings.some((w) => w.includes("telemetría") && w.includes("boom")));
  });

  test("un callback async que rechaza no produce unhandledRejection", async () => {
    let unhandled = false;
    const onUnhandled = () => { unhandled = true; };
    process.on("unhandledRejection", onUnhandled);
    try {
      const result = await run(unsafe({ code: "1", onTelemetry: async () => { throw new Error("async boom"); } }));
      assert.equal(result.status, "ok");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(unhandled, false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("valida que onTelemetry sea una función", async () => {
    await assert.rejects(run(unsafe({ code: "1", onTelemetry: "x" })), TypeError);
  });
});

describe("telemetría: ataques (nono)", { skip: nonoSkip }, () => {
  // El código intenta colar contenido en la telemetría: por stdout, stderr, el
  // nombre de un error, variables de entorno y marcas falsas de arranque.
  test("la telemetría no contiene salida, código ni variables de entorno", async () => {
    const code = `
      process.stderr.write("\\u0000AICR_STARTED\\u0000");
      console.log("${SECRET_VALUE}-stdout");
      console.error("${SECRET_VALUE}-stderr " + process.env.TOKEN);
      throw new Error("${SECRET_VALUE}-throw");
    `;
    const { result, events } = await collect({
      provider: "nono",
      logDir: tempLogDir(),
      code: `/* ${SECRET_VALUE}-source */` + code,
      env: { TOKEN: `${SECRET_VALUE}-env` },
    });
    // Prueba de que el ataque corrió: el secreto sí llegó a la salida del resultado.
    assert.ok(result.stdout.includes(`${SECRET_VALUE}-stdout`), "el ataque no se ejecutó");
    assert.ok(result.stderr.includes(`${SECRET_VALUE}-env`), "el ataque no se ejecutó");
    const serialized = JSON.stringify(events);
    if (serialized.includes(SECRET_VALUE)) console.log(`LEAKED: ${serialized}`);
    assert.ok(!serialized.includes(SECRET_VALUE));
    assertShape(events[0], result);
    assert.equal(result.status, "failed");
  });
});
