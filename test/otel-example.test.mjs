// examples/otel-telemetry.mjs con un tracer y un meter simulados, con la misma
// forma que @opentelemetry/api: no se instala ni se exporta nada.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { otelTelemetry } from "../examples/otel-telemetry.mjs";
import { run } from "../dist/index.js";
import { tempLogDir } from "./helpers.mjs";

function fakeOtel() {
  const spans = [];
  const records = [];
  const instruments = {};
  const tracer = {
    startSpan(name, options) {
      const span = { name, options, attributes: { ...options.attributes }, status: null, ended: null };
      spans.push(span);
      return {
        setStatus: (s) => { span.status = s; },
        end: (t) => { span.ended = t; },
      };
    },
  };
  const meter = {
    createHistogram(name, options) {
      instruments[name] = options;
      return { record: (value, attributes) => records.push({ name, value, attributes }) };
    },
  };
  return { tracer, meter, spans, records, instruments };
}

const runWith = (otel, extra) =>
  run({ provider: "local-unsafe", allowUnsafe: true, logDir: tempLogDir(), onTelemetry: otelTelemetry(otel), ...extra });

describe("examples/otel-telemetry.mjs", () => {
  test("crea un span aicr.run con convenciones semánticas y tiempos explícitos", async () => {
    const otel = fakeOtel();
    const result = await runWith(otel, { code: "console.log('x')" });
    assert.equal(otel.spans.length, 1);
    const s = otel.spans[0];
    assert.equal(s.name, "aicr.run");
    assert.equal(s.options.kind, 0); // SpanKind.INTERNAL
    assert.equal(s.attributes["process.exit.code"], 0);
    assert.equal(s.attributes["aicr.run.id"], result.logId);
    assert.equal(s.attributes["aicr.run.status"], "ok");
    assert.equal(s.attributes["aicr.run.provider"], "local-unsafe");
    assert.equal(s.attributes["error.type"], undefined);
    assert.equal(s.status, null, "un run ok deja el estado UNSET");
    assert.ok(typeof s.options.startTime === "number" && s.ended >= s.options.startTime);
    for (const [k, v] of Object.entries(s.attributes)) {
      assert.match(k, /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, `nombre de atributo: ${k}`);
      assert.ok(["string", "number", "boolean"].includes(typeof v), `${k} es primitivo`);
    }
  });

  test("un timeout marca el span como ERROR con error.type", async () => {
    const otel = fakeOtel();
    await runWith(otel, { code: "while(true){}", limits: { timeoutMs: 300 } });
    const s = otel.spans[0];
    assert.equal(s.status.code, 2); // SpanStatusCode.ERROR
    assert.equal(s.attributes["error.type"], "timeout");
    assert.equal(s.attributes["aicr.run.limit_hit"], "time");
    assert.equal(s.attributes["process.exit.code"], undefined, "sin código de salida no se pone el atributo");
  });

  test("histogramas en segundos, con atributos de baja cardinalidad", async () => {
    const otel = fakeOtel();
    await runWith(otel, { code: "1" });
    assert.equal(otel.instruments["aicr.run.duration"].unit, "s");
    assert.equal(otel.instruments["aicr.run.phase.duration"].unit, "s");
    const total = otel.records.filter((r) => r.name === "aicr.run.duration");
    assert.equal(total.length, 1);
    assert.ok(total[0].value > 0 && total[0].value < 60, `segundos, no ms: ${total[0].value}`);
    const phases = otel.records.filter((r) => r.name === "aicr.run.phase.duration").map((r) => r.attributes["aicr.run.phase"]);
    assert.deepEqual(phases.sort(), ["boot", "cleanup", "execute", "log", "prepare"]);
    for (const r of otel.records) {
      assert.equal(r.attributes["aicr.run.id"], undefined, "el id por ejecución no va en métricas");
    }
  });

  test("crea los instrumentos una sola vez", async () => {
    const otel = fakeOtel();
    let created = 0;
    const meter = { createHistogram: (...a) => { created++; return otel.meter.createHistogram(...a); } };
    const cb = otelTelemetry({ tracer: otel.tracer, meter });
    for (let i = 0; i < 2; i++) await run({ provider: "local-unsafe", allowUnsafe: true, logDir: tempLogDir(), code: "1", onTelemetry: cb });
    assert.equal(created, 2);
    assert.equal(otel.spans.length, 2);
  });

  test("funciona solo con tracer o solo con meter", async () => {
    const a = fakeOtel();
    await runWith({ tracer: a.tracer }, { code: "1" });
    assert.equal(a.spans.length, 1);
    const b = fakeOtel();
    await runWith({ meter: b.meter }, { code: "1" });
    assert.ok(b.records.length > 0);
    assert.throws(() => otelTelemetry({}), TypeError);
  });
});
