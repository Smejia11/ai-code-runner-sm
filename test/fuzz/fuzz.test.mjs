// Pruebas de fuzzing basadas en propiedades con fast-check.
//
// fast-check genera las entradas (nombres de archivo, límites, resultados de
// proceso, entradas de log, duraciones) y, si una propiedad falla, reduce el
// caso a un ejemplo mínimo e imprime la semilla para reproducirlo.
//
// Cada bloque nombra la amenaza de THREAT-MODEL.md que ejercita. Estas pruebas
// no lanzan el sandbox: atacan la validación y el log, que son los puntos donde
// una entrada inesperada podría saltarse una capa.
//
// Variables de entorno:
//   FUZZ_RUNS_FACTOR  multiplica numRuns (por defecto 1). El workflow semanal usa 50.
//   FUZZ_SEED         reproduce una ejecución con la semilla que imprime un fallo.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import fc from "fast-check";
import { appendLog, verifyLog } from "../../dist/index.js";
import { buildNodeArgs, BOOT_FILE } from "../../dist/node-args.js";
import { classify, LIMIT_BOUNDS, parseDuration, resolveLimits, TEST_FILE, validateOptions } from "../../dist/validate.js";

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

const factor = Number(process.env.FUZZ_RUNS_FACTOR ?? "1");
if (!Number.isFinite(factor) || factor < 1) throw new TypeError("FUZZ_RUNS_FACTOR debe ser un número >= 1");
const seed = process.env.FUZZ_SEED === undefined ? undefined : Number(process.env.FUZZ_SEED);

/** Parámetros comunes de fast-check: numRuns escalado y semilla opcional. */
const params = (numRuns) => ({ numRuns: Math.ceil(numRuns * factor), ...(seed === undefined ? {} : { seed }) });

const scratch = mkdtempSync(join(tmpdir(), "aicr-fuzz-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let fileCounter = 0;
const freshLogFile = () => join(scratch, `log-${fileCounter++}.jsonl`);

// ---------------------------------------------------------------------------
// Generadores
// ---------------------------------------------------------------------------

const TEST_EXTENSIONS = ["mjs", "cjs", "js", "ts", "mts", "cts"];

/** Piezas que un atacante usaría para salir del directorio o confundir a node. */
const hostilePiece = fc.constantFrom(
  "..", ".", "/", "\\", "\0", "~", "%2e%2e", "..\\", "../", "./", "/etc/passwd", "C:\\",
  "-", "--", "--allow-child-process", "--require=", "--import=", "=", "*", "?", " ", "\n",
  BOOT_FILE, ".test.mjs", "node_modules", "\u202e", "\uff0e\uff0e", "%00",
);

/** Nombres arbitrarios: mezcla de texto Unicode, piezas hostiles y extensiones de test. */
const anyFileName = fc
  .array(fc.oneof(fc.string({ unit: "grapheme", maxLength: 6 }), hostilePiece, fc.constantFrom(...TEST_EXTENSIONS.map((e) => `.test.${e}`))), {
    minLength: 1,
    maxLength: 6,
  })
  .map((parts) => parts.join(""));

/** Nombres que el contrato documentado acepta ("suma.test.mjs"). */
const validFileName = fc
  .tuple(
    fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,20}$/),
    fc.constantFrom(...TEST_EXTENSIONS),
  )
  .map(([stem, ext]) => `${stem}.test.${ext}`);

/** Cualquier valor que un llamador en JavaScript podría pasar como límite. */
const anyLimitValue = fc.oneof(
  fc.integer(),
  fc.double(),
  fc.constantFrom(NaN, Infinity, -Infinity, 0, -0, -1, 2 ** 31, 2 ** 53, Number.MAX_VALUE, Number.MIN_VALUE),
  fc.string({ maxLength: 8 }),
  fc.constantFrom(null, undefined, true, false, [], {}, 10n),
);

// ---------------------------------------------------------------------------
// Amenazas 1 y 8: nombres de archivo que salen del directorio de trabajo
// ---------------------------------------------------------------------------

describe("fuzz: nombres de archivos de test (amenazas 1 y 8)", () => {
  const workdir = join(tmpdir(), "aicr-work-fuzz");

  test("un nombre aceptado nunca sale del directorio ni se confunde con una opción de node", () => {
    fc.assert(
      fc.property(anyFileName, (name) => {
        let accepted = true;
        try {
          validateOptions({ provider: "nono", testFiles: { [name]: "" } });
        } catch (err) {
          assert.ok(err instanceof TypeError, `error inesperado para ${JSON.stringify(name)}: ${err}`);
          accepted = false;
        }
        if (!accepted) return;
        assert.match(name, TEST_FILE);
        assert.ok(!/[/\\\0]/.test(name), `separador o NUL aceptado: ${JSON.stringify(name)}`);
        assert.ok(!name.startsWith("-"), `nombre que node leería como opción: ${JSON.stringify(name)}`);
        assert.notEqual(name, BOOT_FILE);
        assert.ok(join(workdir, name).startsWith(workdir + sep), `sale del directorio: ${JSON.stringify(name)}`);
      }),
      params(3000),
    );
  });

  test("todo nombre válido se acepta", () => {
    fc.assert(
      fc.property(fc.uniqueArray(validFileName, { minLength: 1, maxLength: 5 }), (names) => {
        validateOptions({ provider: "nono", testFiles: Object.fromEntries(names.map((n) => [n, ""])) });
      }),
      params(1000),
    );
  });

  test("los argumentos de node nunca habilitan permisos extra, sea cual sea el nombre", () => {
    const forbidden = /^--allow-(child-process|worker|addons|wasi|net)\b|^--(inspect|require|import|eval|experimental-loader|loader)\b/;
    fc.assert(
      fc.property(fc.uniqueArray(validFileName, { minLength: 1, maxLength: 5 }), fc.boolean(), (names, nodePermission) => {
        const args = buildNodeArgs(workdir, {
          mode: "test",
          entryFiles: names,
          limits: { timeoutMs: 1000, memoryMb: 64, maxOutputBytes: 1024 },
          nodePermission,
        });
        const entries = args.slice(-names.length);
        assert.deepEqual(entries, names);
        for (const a of args.slice(0, -names.length)) {
          if (a === "--require") continue;
          assert.ok(!forbidden.test(a), `flag inesperada: ${a}`);
        }
        for (const e of entries) assert.ok(!e.startsWith("-"));
      }),
      params(500),
    );
  });

  test("exactamente uno de code o testFiles", () => {
    fc.assert(
      fc.property(fc.option(fc.string(), { nil: undefined }), fc.option(fc.constant({ "a.test.mjs": "" }), { nil: undefined }), (code, testFiles) => {
        const both = code !== undefined && testFiles !== undefined;
        const none = code === undefined && testFiles === undefined;
        const call = () => validateOptions({ provider: "nono", code, testFiles });
        if (both || none) assert.throws(call, TypeError);
        else call();
      }),
      params(200),
    );
  });
});

// ---------------------------------------------------------------------------
// Amenaza 6: límites de recursos que se desactivan con valores raros
// ---------------------------------------------------------------------------

describe("fuzz: límites de recursos (amenaza 6)", () => {
  test("un límite inválido se rechaza; uno aceptado es un entero dentro de su rango", () => {
    fc.assert(
      fc.property(
        fc.record({ timeoutMs: anyLimitValue, memoryMb: anyLimitValue, maxOutputBytes: anyLimitValue }, { requiredKeys: [] }),
        (limits) => {
          let resolved;
          try {
            resolved = resolveLimits(limits);
          } catch (err) {
            assert.ok(err instanceof TypeError, String(err));
            return;
          }
          for (const key of ["timeoutMs", "memoryMb", "maxOutputBytes"]) {
            const v = resolved[key];
            const [min, max] = LIMIT_BOUNDS[key];
            assert.ok(Number.isSafeInteger(v) && v >= min && v <= max, `${key}=${String(v)} con entrada ${String(limits[key])}`);
          }
        },
      ),
      params(3000),
    );
  });

  test("todo límite entero dentro de su rango se respeta tal cual", () => {
    const inRange = (key) => fc.integer({ min: LIMIT_BOUNDS[key][0], max: LIMIT_BOUNDS[key][1] });
    fc.assert(
      fc.property(inRange("timeoutMs"), inRange("memoryMb"), inRange("maxOutputBytes"), (timeoutMs, memoryMb, maxOutputBytes) => {
        assert.deepEqual(resolveLimits({ timeoutMs, memoryMb, maxOutputBytes }), { timeoutMs, memoryMb, maxOutputBytes });
      }),
      params(500),
    );
  });

  test("parseDuration devuelve un entero seguro o lanza TypeError", () => {
    const durationLike = fc.oneof(
      fc.string({ maxLength: 12 }),
      fc.tuple(fc.stringMatching(/^\d{1,25}$/), fc.constantFrom("", "ms", "s", "m", "MS", " s")).map(([n, u]) => n + u),
      fc.constantFrom("-1s", "1e3", "0x10", "Infinity", "NaN", " 5s ", "5 s", "1.5s", "", "s", "ms"),
    );
    fc.assert(
      fc.property(durationLike, (text) => {
        let ms;
        try {
          ms = parseDuration(text);
        } catch (err) {
          assert.ok(err instanceof TypeError, String(err));
          return;
        }
        assert.ok(Number.isSafeInteger(ms) && ms >= 0, `${JSON.stringify(text)} -> ${ms}`);
        const m = /^(\d+)(ms|s)?$/.exec(text.trim());
        assert.ok(m, `aceptó un formato no documentado: ${JSON.stringify(text)}`);
        assert.equal(ms, m[2] === "ms" ? Number(m[1]) : Number(m[1]) * 1000);
      }),
      params(2000),
    );
  });
});

// ---------------------------------------------------------------------------
// "Un timeout, un límite o un fallo del sandbox nunca se reporta como ok"
// ---------------------------------------------------------------------------

describe("fuzz: clasificación del resultado", () => {
  const outcome = fc.record({
    stdout: fc.string(),
    stderr: fc.oneof(fc.string(), fc.constantFrom("FATAL ERROR: Reached heap limit Allocation failed", "JavaScript heap out of memory")),
    exitCode: fc.option(fc.integer({ min: -255, max: 255 }), { nil: null }),
    signal: fc.option(fc.constantFrom("SIGKILL", "SIGTERM", "SIGSEGV"), { nil: null }),
    timedOut: fc.boolean(),
    outputExceeded: fc.boolean(),
    sandboxFailed: fc.boolean(),
  });

  test("ok solo cuando el proceso terminó con 0 y no se tocó ningún límite", () => {
    fc.assert(
      fc.property(outcome, (o) => {
        const { status, limitHit } = classify(o);
        if (status === "ok") {
          assert.equal(o.exitCode, 0);
          assert.ok(!o.timedOut && !o.outputExceeded && !o.sandboxFailed);
          assert.ok(!/heap out of memory|Allocation failed/i.test(o.stderr));
        }
        if (o.timedOut) assert.equal(status, "timeout");
        if (o.outputExceeded) assert.notEqual(status, "ok");
        if (o.sandboxFailed) assert.notEqual(status, "ok");
        assert.equal(limitHit !== null, status === "timeout" || status === "resource_limit");
      }),
      params(3000),
    );
  });
});

// ---------------------------------------------------------------------------
// Amenaza 7: borrar o modificar el log
// ---------------------------------------------------------------------------

describe("fuzz: log con cadena de hashes (amenaza 7)", () => {
  const entry = fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 5 });
  const entries = fc.array(entry, { minLength: 1, maxLength: 6 });

  const writeLog = (list) => {
    const file = freshLogFile();
    let head;
    for (const e of list) head = appendLog(file, e);
    return { file, head };
  };

  test("toda cadena escrita con appendLog se valida", () => {
    fc.assert(
      fc.property(entries, (list) => {
        const { file, head } = writeLog(list);
        const r = verifyLog(file, { expectedHead: head });
        assert.equal(r.valid, true, r.error);
        assert.equal(r.entries, list.length);
        assert.equal(r.head, head);
      }),
      params(300),
    );
  });

  test("editar un carácter de cualquier línea se detecta", () => {
    fc.assert(
      fc.property(entries, fc.nat(), fc.nat(), fc.string({ minLength: 1, maxLength: 1 }), (list, li, ci, ch) => {
        const { file } = writeLog(list);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        const i = li % lines.length;
        const j = ci % lines[i].length;
        fc.pre(lines[i][j] !== ch);
        const edited = lines[i].slice(0, j) + ch + lines[i].slice(j + 1);
        // Un cambio que no altera el JSON interpretado (p. ej. \u001f -> \u001F)
        // no cambia ningún dato: no cuenta como manipulación.
        let same = false;
        try {
          same = JSON.stringify(JSON.parse(edited)) === JSON.stringify(JSON.parse(lines[i]));
        } catch {
          // JSON inválido: verifyLog debe detectarlo.
        }
        fc.pre(!same);
        lines[i] = edited;
        writeFileSync(file, lines.join("\n") + "\n");
        assert.equal(verifyLog(file).valid, false, `no detectó la edición en la línea ${i + 1}`);
      }),
      params(500),
    );
  });

  test("borrar, duplicar o reordenar líneas se detecta", () => {
    fc.assert(
      fc.property(fc.array(entry, { minLength: 2, maxLength: 6 }), fc.nat(), fc.constantFrom("borrar", "duplicar", "intercambiar"), (list, k, op) => {
        const { file } = writeLog(list);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        // Borrar solo la última línea es un truncado: lo cubre la prueba siguiente.
        const i = op === "borrar" ? k % (lines.length - 1) : k % lines.length;
        if (op === "borrar") lines.splice(i, 1);
        if (op === "duplicar") lines.splice(i, 0, lines[i]);
        if (op === "intercambiar") {
          const j = (i + 1) % lines.length;
          fc.pre(lines[i] !== lines[j]);
          [lines[i], lines[j]] = [lines[j], lines[i]];
        }
        writeFileSync(file, lines.join("\n") + "\n");
        assert.equal(verifyLog(file).valid, false, `no detectó "${op}" en la línea ${i + 1}`);
      }),
      params(500),
    );
  });

  test("truncar el final o reescribir la cadena solo se detecta con el último hash guardado aparte", () => {
    fc.assert(
      fc.property(fc.array(entry, { minLength: 2, maxLength: 6 }), fc.integer({ min: 1, max: 5 }), entry, (list, cut, forged) => {
        const { file, head } = writeLog(list);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        const keep = Math.max(1, lines.length - cut);

        // Truncado: la cadena que queda es coherente por sí sola.
        writeFileSync(file, lines.slice(0, keep).join("\n") + "\n");
        assert.equal(verifyLog(file).valid, true, "limitación documentada: sin ancla el truncado no se ve");
        assert.equal(verifyLog(file, { expectedHead: head }).valid, false, "con el último hash guardado aparte, sí");

        // Reescritura: quien controla el archivo puede recalcular los hashes.
        // Si la entrada "falsa" es idéntica a la original, no hay manipulación.
        fc.pre(JSON.stringify(forged) !== JSON.stringify(list[keep]));
        appendLog(file, forged);
        assert.equal(verifyLog(file).valid, true, "limitación documentada: sin ancla la reescritura no se ve");
        assert.equal(verifyLog(file, { expectedHead: head }).valid, false);
      }),
      params(300),
    );
  });

  test("verifyLog nunca lanza, sea cual sea el contenido del archivo", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.array(fc.jsonValue()).map((xs) => xs.map((x) => JSON.stringify(x)).join("\n"))), (content) => {
        const file = freshLogFile();
        writeFileSync(file, content);
        const r = verifyLog(file);
        assert.equal(typeof r.valid, "boolean");
      }),
      params(1000),
    );
  });
});
