#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parseArgs } from "node:util";
import { ps } from "./ps.js";
import { run } from "./run.js";
import { parseDuration } from "./validate.js";
import type { ProviderName, RunStatus } from "./types.js";

const USAGE = `Uso:
  ai-runner run <archivo.js|archivo.ts> [opciones]
  ai-runner test <archivo.test.mjs>... [opciones]
  ai-runner ps [--watch] [--json]     Muestra los procesos de sandbox en ejecución

Opciones:
  --provider <nono|e2b|local-unsafe>  Proveedor de sandbox (por defecto: nono)
  --timeout <5s|500ms|10>             Tiempo máximo (por defecto: 10s)
  --memory <MB>                       Heap máximo de V8 en MB (por defecto: 256)
  --max-output <bytes>                Salida máxima (por defecto: 1048576)
  --log-dir <ruta>                    Directorio del log (por defecto: ~/.ai-code-runner/logs)
  --allow-unsafe                      Necesario para --provider local-unsafe (solo desarrollo)
  --json                              Imprime el resultado completo en JSON
  --watch                             Solo ps: refresca cada segundo (Ctrl+C para salir)
  -h, --help                          Muestra esta ayuda

Códigos de salida: 0 ok · 1 failed · 2 timeout o límite · 3 error del sandbox · 64 uso incorrecto`;

const EXIT: Record<RunStatus, number> = { ok: 0, failed: 1, timeout: 2, resource_limit: 2, sandbox_error: 3 };

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      provider: { type: "string", default: "nono" },
      timeout: { type: "string" },
      memory: { type: "string" },
      "max-output": { type: "string" },
      "log-dir": { type: "string" },
      "allow-unsafe": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      watch: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const [command, ...files] = positionals;
  if (command === "ps" && files.length === 0 && !values.help) return ps({ watch: values.watch, json: values.json });
  if (values.help || values.watch || !command || files.length === 0 || (command !== "run" && command !== "test")) {
    console.log(USAGE);
    return values.help ? 0 : 64;
  }

  const limits = {
    ...(values.timeout ? { timeoutMs: parseDuration(values.timeout) } : {}),
    ...(values.memory ? { memoryMb: Number(values.memory) } : {}),
    ...(values["max-output"] ? { maxOutputBytes: Number(values["max-output"]) } : {}),
  };
  const common = {
    provider: values.provider as ProviderName,
    limits,
    allowUnsafe: values["allow-unsafe"],
    ...(values["log-dir"] ? { logDir: values["log-dir"] } : {}),
  };

  const result =
    command === "run"
      ? await run({
          ...common,
          code: readFileSync(files[0]!, "utf8"),
          language: extname(files[0]!) === ".ts" ? "ts" : "js",
        })
      : await run({
          ...common,
          testFiles: Object.fromEntries(files.map((f) => [basename(f), readFileSync(f, "utf8")])),
        });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    for (const w of result.warnings) console.error(`aviso: ${w}`);
    console.error(`\n[ai-runner] ${result.status}${result.limitHit ? ` (límite: ${result.limitHit})` : ""} · exit ${result.exitCode} · ${result.durationMs} ms · log ${result.logId}`);
  }
  return EXIT[result.status];
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`ai-runner: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(64);
  },
);
