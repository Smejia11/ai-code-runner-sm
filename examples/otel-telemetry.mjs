// Adaptador de ejemplo: convierte RunTelemetry en un span y métricas de OpenTelemetry.
// No forma parte del paquete y no añade dependencias: recibe el tracer y el meter de
// @opentelemetry/api que tu aplicación ya tiene configurados.
//
//   import { trace, metrics } from "@opentelemetry/api";
//   import { otelTelemetry } from "./otel-telemetry.mjs";
//
//   const onTelemetry = otelTelemetry({
//     tracer: trace.getTracer("ai-code-runner-sm"),
//     meter: metrics.getMeter("ai-code-runner-sm"),
//   });
//   await run({ provider: "nono", code, onTelemetry });
//
// Convenciones:
// - Atributos estándar donde existen: `process.exit.code` y `error.type`.
// - El resto, en el espacio de nombres propio `aicr.*`, en minúsculas y con puntos.
// - Duraciones en segundos (unidad "s"), como piden las convenciones semánticas.
// - Las métricas solo llevan atributos de baja cardinalidad: nunca `aicr.run.id`.
// - El span se crea al terminar, con startTime y endTime explícitos, y queda como hijo
//   del span activo de quien llama a run() (si hay un context manager configurado).

// Valores de @opentelemetry/api, copiados para no depender del paquete.
const SPAN_KIND_INTERNAL = 0;
const SPAN_STATUS_ERROR = 2;

const PHASES = ["prepare", "boot", "execute", "cleanup", "log"];
const seconds = (ms) => ms / 1000;

/**
 * @param {{ tracer?: import("@opentelemetry/api").Tracer, meter?: import("@opentelemetry/api").Meter }} otel
 * @returns {(t: import("ai-code-runner-sm").RunTelemetry) => void}
 */
export function otelTelemetry({ tracer, meter } = {}) {
  if (!tracer && !meter) throw new TypeError("otelTelemetry necesita tracer, meter o ambos");

  const runDuration = meter?.createHistogram("aicr.run.duration", {
    unit: "s",
    description: "Duración total de run(), desde la validación hasta la telemetría.",
  });
  const phaseDuration = meter?.createHistogram("aicr.run.phase.duration", {
    unit: "s",
    description: "Duración de cada fase de run(); el atributo aicr.run.phase indica cuál.",
  });

  return (t) => {
    const failed = t.status !== "ok";
    // Atributos comunes y de baja cardinalidad: valen para spans y métricas.
    const common = {
      "aicr.run.status": t.status,
      "aicr.run.provider": t.provider,
      "aicr.run.mode": t.mode,
      "aicr.run.language": t.language,
      ...(failed ? { "error.type": t.status } : {}),
    };

    if (tracer) {
      const end = Date.parse(t.at) - t.phases.prepareMs + t.phases.totalMs;
      const start = end - t.phases.totalMs;
      const attributes = {
        ...common,
        "aicr.run.id": t.logId,
        "aicr.run.file_count": t.fileCount,
        "aicr.run.stdout.size": t.stdoutBytes,
        "aicr.run.stderr.size": t.stderrBytes,
        "aicr.limits.timeout": seconds(t.limits.timeoutMs),
        "aicr.limits.memory": t.limits.memoryMb * 1024 * 1024,
        "aicr.limits.output.size": t.limits.maxOutputBytes,
        ...(t.limitHit ? { "aicr.run.limit_hit": t.limitHit } : {}),
        ...(t.exitCode !== null ? { "process.exit.code": t.exitCode } : {}),
      };
      for (const phase of PHASES) {
        const ms = t.phases[`${phase}Ms`];
        if (ms !== null) attributes[`aicr.run.phase.${phase}.duration`] = seconds(ms);
      }
      const span = tracer.startSpan("aicr.run", { kind: SPAN_KIND_INTERNAL, startTime: start, attributes });
      if (failed) span.setStatus({ code: SPAN_STATUS_ERROR, message: t.status });
      span.end(end);
    }

    if (meter) {
      runDuration.record(seconds(t.phases.totalMs), common);
      for (const phase of PHASES) {
        const ms = t.phases[`${phase}Ms`];
        if (ms !== null) phaseDuration.record(seconds(ms), { ...common, "aicr.run.phase": phase });
      }
    }
  };
}
