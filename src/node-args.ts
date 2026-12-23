import type { ExecutionRequest } from "./types.js";

export const BOOT_FILE = "__aicr_boot.cjs";

/** Entrada de un proceso caliente del pool: espera la orden del host y luego carga el código. */
export const WARM_FILE = "__aicr_warm.cjs";

/** Archivos de entrada que un proceso caliente acepta cargar. */
export const WARM_ENTRIES = ["main.js", "main.ts"] as const;

/** Preload que marca el arranque real del código (ver START_MARKER en exec.ts). */
/**
 * Se ejecuta con --require antes del código: marca el arranque (para detectar fallos del
 * sandbox) y bloquea las conexiones a sockets Unix del anfitrión (ver THREAT-MODEL.md).
 */
export const BOOT_SOURCE = [
  "\"use strict\";",
  "// Sin espacio para su archivo de estado, nono usa /dev/null y al terminar borra esa ruta.",
  "// Se avisa al host y se espera: el host mata a nono antes de que llegue a hacerlo.",
  "if (process.env.NONO_CAP_FILE === \"/dev/null\") {",
  "  require(\"node:fs\").writeSync(2, \"\\u0000AICR_NOSTATE\\u0000\");",
  "  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
  "}",
  "// HOME y TMPDIR de nono son del host: el código recibe los que pidió el usuario, si los pidió.",
  "if (process.env.AICR_USER_ENV) {",
  "  const user = JSON.parse(process.env.AICR_USER_ENV);",
  "  delete process.env.AICR_USER_ENV;",
  "  delete process.env.TMPDIR;",
  "  Object.assign(process.env, user);",
  "}",
  "// En un proceso caliente del pool la marca la escribe __aicr_warm.cjs al recibir la orden.",
  "if (require(\"node:path\").basename(process.argv[1] || \"\") !== \"__aicr_warm.cjs\") process.stderr.write(\"\\u0000AICR_STARTED\\u0000\");",
  "// Bloquea conexiones a sockets Unix (por ruta o abstractos) antes de que corra el código.",
  "// Node >= 25: --permission sin --allow-net ya deniega la red, sockets Unix incluidos.",
  "// Node 22/24: el Permission Model no cubre la red. Con --permission, process.binding está",
  "// denegado, así que el código no puede llegar a pipe_wrap por debajo de esta comprobación.",
  "// Es endurecimiento en JavaScript, no una frontera del sistema (ver THREAT-MODEL.md).",
  "(() => {",
  "  const net = require(\"node:net\");",
  "  const original = net.Socket.prototype.connect;",
  "  const isUnix = (args) => {",
  "    let o = args[0];",
  "    if (Array.isArray(o)) o = o[0];",
  "    if (typeof o === \"string\") return !/^\\d+$/.test(o);",
  "    return o !== null && typeof o === \"object\" && o.path !== undefined && o.path !== null;",
  "  };",
  "  function connect(...args) {",
  "    if (isUnix(args)) {",
  "      const err = new Error(\"ai-code-runner-sm: las conexiones a sockets Unix están bloqueadas en el sandbox\");",
  "      err.code = \"ERR_ACCESS_DENIED\";",
  "      // Como el Permission Model de Node 26: el error llega por el evento \"error\" del socket.",
  "      process.nextTick(() => this.destroy(err));",
  "      return this;",
  "    }",
  "    return Reflect.apply(original, this, args);",
  "  }",
  "  Object.defineProperty(net.Socket.prototype, \"connect\", { value: connect, writable: false, configurable: false, enumerable: false });",
  "})();",
  "",
].join("\n");

const nodeMajor = (version: string) => Number(version.replace(/^v/, "").split(".")[0]);

/**
 * Argumentos de `node` con el Permission Model como capa extra.
 * No es un límite de seguridad frente a código malicioso (ver THREAT-MODEL.md):
 * el aislamiento real lo da el proveedor (nono o microVM).
 *
 * Se omiten a propósito --allow-child-process, --allow-worker, --allow-addons,
 * --allow-wasi y --allow-net: todo eso queda denegado.
 */
export function buildNodeArgs(dir: string, req: Pick<ExecutionRequest, "mode" | "entryFiles" | "limits" | "nodePermission">, nodeVersion = process.version): string[] {
  const permission = req.nodePermission ? ["--permission", `--allow-fs-read=${dir}`, `--allow-fs-write=${dir}`] : [];
  const args = [
    ...permission,
    `--max-old-space-size=${req.limits.memoryMb}`,
    "--disable-warning=ExperimentalWarning",
    "--require",
    `${dir}/${BOOT_FILE}`,
  ];
  if (req.mode === "test") {
    // node --test lanza un proceso por archivo; sin --allow-child-process eso falla,
    // así que los tests corren en el mismo proceso. Las rutas van relativas al
    // directorio de trabajo (cwd), porque el runner expande patrones leyendo
    // directorios y el Permission Model no deja leer fuera de `dir`.
    const isolation = nodeMajor(nodeVersion) >= 23 ? "--test-isolation=none" : "--experimental-test-isolation=none";
    // Reporter TAP fijo: desde Node 24 el reporter por defecto cambia según el entorno,
    // y la salida debe ser estable para quien la procese.
    return [...args, "--test", isolation, "--test-reporter=tap", ...req.entryFiles];
  }
  return [...args, `${dir}/${req.entryFiles[0]}`];
}

/**
 * Entrada de un proceso caliente. Corre después de BOOT_SOURCE (--require), así que las
 * protecciones ya están puestas. Avisa que está listo y se bloquea leyendo stdin:
 * - Si stdin se cierra sin una orden (el host terminó o cerró el pool), sale sin hacer nada.
 * - La única orden válida es "go main.js" o "go main.ts". El host cierra stdin después,
 *   así que el código lee stdin vacío, como en frío.
 * - Al recibirla escribe la marca de arranque y carga el código como módulo de entrada.
 */
export const WARM_SOURCE = [
  "\"use strict\";",
  "const fs = require(\"node:fs\");",
  "const path = require(\"node:path\");",
  "const { pathToFileURL } = require(\"node:url\");",
  "process.stderr.write(\"\\u0000AICR_READY\\u0000\");",
  "const buf = Buffer.alloc(64);",
  "let msg = \"\";",
  "while (!msg.includes(\"\\n\")) {",
  "  let n = 0;",
  "  try {",
  "    n = fs.readSync(0, buf, 0, buf.length, null);",
  "  } catch (e) {",
  "    if (e && e.code === \"EAGAIN\") { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; }",
  "    process.exit(0);",
  "  }",
  "  if (n === 0) process.exit(0);",
  "  msg += buf.toString(\"latin1\", 0, n);",
  "  if (msg.length > 64) process.exit(0);",
  "}",
  "const m = /^go (main\\.(?:js|ts))\\n$/.exec(msg);",
  "if (!m) process.exit(0);",
  "const entry = path.join(__dirname, m[1]);",
  "process.argv[1] = entry;",
  "process.stderr.write(\"\\u0000AICR_STARTED\\u0000\");",
  "import(pathToFileURL(entry).href).catch((err) => { process.exitCode = 1; setImmediate(() => { throw err; }); });",
  "",
].join("\n");

/** Argumentos de `node` para un proceso caliente: las mismas capas que en frío. */
export function buildWarmNodeArgs(dir: string, req: Pick<ExecutionRequest, "limits" | "nodePermission">, nodeVersion = process.version): string[] {
  return buildNodeArgs(dir, { mode: "code", entryFiles: [WARM_FILE], limits: req.limits, nodePermission: req.nodePermission }, nodeVersion);
}
