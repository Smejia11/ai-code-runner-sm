import { lookup as dnsLookup } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";
import { CapabilityError } from "./execute.js";
import type { CapabilityContext, CapabilityDefinition, CapabilityTraits } from "../types.js";

export interface HttpGetOptions {
  /**
   * Hosts permitidos, exactos (sin comodines): ["docs.nodejs.org"]. No se
   * admiten IPs: la verificación de IP privada se hace sobre lo que resuelve el DNS.
   */
  allow: string[];
  /** Prefijos de ruta permitidos, por ejemplo ["/api/"]. Por defecto cualquiera. */
  paths?: string[];
  /** Permitir query string (?a=b). Por defecto false: la query es un canal de exfiltración. */
  allowQuery?: boolean;
  /** Tamaño máximo del cuerpo, en bytes. Por defecto 256 KiB, máximo 1 MiB. */
  maxBytes?: number;
  /** Tiempo total (DNS + conexión + TLS + cuerpo). Por defecto 10 000 ms, máximo 60 000. */
  timeoutMs?: number;
  /** Tipos de contenido permitidos (prefijos). Por defecto texto, JSON y XML. */
  contentTypes?: string[];
  /** Nombre de la capacidad. Por defecto "http.get". */
  name?: string;
  maxCalls?: number;
  requiresApproval?: boolean;
  /** Por defecto { untrustedContent: true, egress: true }: no lo bajes sin una razón. */
  traits?: CapabilityTraits;
}

/** Solo para tests: no se exporta desde el paquete. */
export interface HttpGetInternals {
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /** Reemplaza la lista de rangos bloqueados (los tests usan 127.0.0.1). */
  blockList?: BlockList;
  ca?: string | Buffer;
  port?: number;
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const MAX_URL = 2048;
const DEFAULT_CONTENT_TYPES = ["text/", "application/json", "application/xml", "application/xhtml+xml"];

/**
 * Rangos que nunca se consultan: loopback, redes privadas, link-local (incluye
 * los metadatos de la nube 169.254.169.254), CGNAT, documentación, multicast,
 * reservados y sus equivalentes IPv6. Las IPv4 dentro de IPv6 (::ffff:,
 * 64:ff9b::, 2002::) se comprueban contra la lista IPv4.
 */
export function defaultBlockList(): BlockList {
  const b = new BlockList();
  const v4: [string, number][] = [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
    ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ];
  for (const [net, prefix] of v4) b.addSubnet(net, prefix, "ipv4");
  const v6: [string, number][] = [
    ["::", 128], ["::1", 128], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ];
  for (const [net, prefix] of v6) b.addSubnet(net, prefix, "ipv6");
  return b;
}

/** Extrae la IPv4 incrustada en una IPv6 (mapeada, NAT64 o 6to4), si la hay. */
function embeddedIPv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1] ?? null;
  const hex = (h: string) => [parseInt(h.slice(0, -2) || "0", 16), parseInt(h.slice(-2), 16)];
  const mapped = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mapped) return [...hex((mapped[1] ?? "").padStart(4, "0")), ...hex((mapped[2] ?? "").padStart(4, "0"))].join(".");
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/.exec(lower);
  if (sixToFour) return [...hex((sixToFour[1] ?? "").padStart(4, "0")), ...hex((sixToFour[2] ?? "").padStart(4, "0"))].join(".");
  return null;
}

export function isBlockedAddress(ip: string, blockList: BlockList): boolean {
  const family = isIP(ip);
  if (family === 0) return true;
  if (family === 4) return blockList.check(ip, "ipv4");
  const v4 = embeddedIPv4(ip);
  if (v4 !== null) return blockList.check(v4, "ipv4") || blockList.check(ip, "ipv6");
  return blockList.check(ip, "ipv6");
}

/**
 * Con `paths`, la ruta se valida tal como la leerá el servidor, no solo como
 * texto codificado. Se rechazan:
 * - separadores, puntos y "%" codificados (%2F, %5C, %2E, %25): tras decodificar
 *   (una o dos veces) podrían formar "../" y salir del prefijo;
 * - controles codificados y "\\";
 * - segmentos "." o ".." con parámetros (como "..;" en Tomcat o Jetty).
 * Las rutas ya llegan normalizadas por URL (sin "/../" ni "%2e%2e" literales).
 */
function checkStrictPath(pathname: string): void {
  for (const m of pathname.matchAll(/%([0-9a-fA-F]{2})/g)) {
    const byte = parseInt(m[1] ?? "0", 16);
    if (byte === 0x2f || byte === 0x5c || byte === 0x2e || byte === 0x25 || byte === 0x3b || byte < 0x20 || byte === 0x7f) {
      throw new CapabilityError("la ruta no puede llevar separadores, puntos, % ni controles codificados");
    }
  }
  if (pathname.includes("\\")) throw new CapabilityError("la ruta no puede contener barras invertidas");
  if (pathname.split("/").some((seg) => /^\.{1,2}(?:;.*)?$/.test(seg))) throw new CapabilityError("la ruta no puede contener segmentos . o ..");
}

/** El prefijo coincide por segmentos completos: "/api" no acepta "/api-admin". */
function matchesPrefix(pathname: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

const defaultLookup = (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Capacidad `http.get`: GET por HTTPS a hosts de una lista exacta.
 *
 * Defensas, cada una con su test:
 * - solo https, puerto 443, sin usuario ni contraseña, sin IP literal, host exacto;
 * - sin query por defecto, prefijos de ruta opcionales, URL ≤ 2048;
 * - DNS resuelto una sola vez; TODAS las direcciones deben ser públicas; la
 *   conexión va a esa IP (con SNI y verificación del certificado para el host),
 *   así un rebinding de DNS no cambia el destino;
 * - sin agente compartido ni proxy del entorno;
 * - sin redirecciones: un 3xx es un error;
 * - sin compresión (Accept-Encoding: identity; Content-Encoding ≠ identity es error);
 * - tipo de contenido permitido, tope de bytes mientras se lee y timeout total.
 */
export function httpGet(options: HttpGetOptions): CapabilityDefinition {
  // Las opciones internas (resolver, lista de bloqueo, CA, puerto) no son parte de
  // la API pública: con ellas se podría permitir una IP privada.
  return createHttpGet(options, {});
}

/** Solo para tests (no se exporta desde el paquete). */
export function createHttpGet(options: HttpGetOptions, internals: HttpGetInternals): CapabilityDefinition {
  if (options === null || typeof options !== "object" || !Array.isArray(options.allow) || options.allow.length === 0) {
    throw new TypeError("httpGet: allow debe ser una lista no vacía de hosts");
  }
  const allow = new Set<string>();
  for (const host of options.allow) {
    const h = typeof host === "string" ? host.toLowerCase() : "";
    if (!HOSTNAME.test(h) || isIP(h) !== 0) throw new TypeError(`httpGet: host inválido en allow: ${String(host)} (usa nombres exactos, sin esquema, puerto, comodines ni IPs)`);
    allow.add(h);
  }
  const paths = options.paths;
  if (paths !== undefined && (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p.startsWith("/")))) {
    throw new TypeError("httpGet: paths debe ser una lista de prefijos que empiezan con /");
  }
  const maxBytes = options.maxBytes ?? 256 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576) throw new TypeError("httpGet: maxBytes debe estar entre 1 y 1048576");
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new TypeError("httpGet: timeoutMs debe estar entre 100 y 60000");
  const contentTypes = (options.contentTypes ?? DEFAULT_CONTENT_TYPES).map((c) => c.toLowerCase());
  const allowQuery = options.allowQuery === true;
  const blockList = internals.blockList ?? defaultBlockList();
  const lookup = internals.lookup ?? defaultLookup;
  const port = internals.port ?? 443;

  function checkUrl(raw: string): URL {
    if (raw.length > MAX_URL) throw new CapabilityError(`la URL supera ${MAX_URL} caracteres`);
    // URL elimina en silencio tabs y saltos de línea: se rechazan antes de parsear.
    // eslint-disable-next-line no-control-regex -- justamente se buscan controles
    if (/[\x00-\x20\x7f]/.test(raw)) throw new CapabilityError("la URL no puede contener espacios ni caracteres de control");
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new CapabilityError("URL inválida");
    }
    if (url.protocol !== "https:") throw new CapabilityError("solo se permite https");
    if (url.username || url.password) throw new CapabilityError("la URL no puede llevar usuario ni contraseña");
    if (url.port !== "") throw new CapabilityError("no se permite indicar puerto");
    const host = url.hostname;
    if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) throw new CapabilityError("no se permiten direcciones IP; usa un host permitido");
    if (!allow.has(host)) throw new CapabilityError(`host no permitido: ${host.slice(0, 100)}; permitidos: ${[...allow].join(", ")}`);
    if (url.search && !allowQuery) throw new CapabilityError("no se permite query string (?…) en esta capacidad");
    if (paths) {
      checkStrictPath(url.pathname);
      if (!paths.some((p) => matchesPrefix(url.pathname, p))) throw new CapabilityError(`ruta no permitida; prefijos permitidos: ${paths.join(", ")}`);
    }
    url.hash = "";
    return url;
  }

  async function handler(args: Readonly<Record<string, string | number | boolean>>, ctx: CapabilityContext) {
    const url = checkUrl(String(args.url));
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;

    // Una sola resolución. Si cualquier dirección es privada, no se consulta.
    let addresses: { address: string; family: number }[];
    try {
      addresses = await lookup(url.hostname);
    } catch {
      throw new CapabilityError("no se pudo resolver el host");
    }
    if (addresses.length === 0) throw new CapabilityError("el host no tiene direcciones");
    if (addresses.some((a) => isBlockedAddress(a.address, blockList))) throw new CapabilityError("el host resuelve a una dirección privada o reservada; no se consulta");
    const target = addresses[0] as { address: string; family: number };

    const reqOptions: RequestOptions = {
      host: target.address,
      family: target.family,
      port,
      path: url.pathname + url.search,
      method: "GET",
      servername: url.hostname,
      headers: {
        host: url.hostname,
        "user-agent": "ai-code-runner-sm/http.get",
        accept: "text/*, application/json;q=0.9, */*;q=0.1",
        "accept-encoding": "identity",
      },
      // Sin agente: sin conexiones reutilizadas ni proxy configurado por el entorno.
      agent: false,
      signal,
      ...(internals.ca === undefined ? {} : { ca: internals.ca }),
    };

    return await new Promise<{ url: string; status: number; contentType: string; bytes: number; body: string }>((resolve, reject) => {
      const fail = (message: string) => reject(new CapabilityError(message));
      const req = request(reqOptions, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return fail(`redirección (${status}) no permitida`);
        }
        if (status !== 200) {
          res.destroy();
          return fail(`HTTP ${status}`);
        }
        const encoding = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
        if (encoding !== "identity") {
          res.destroy();
          return fail(`contenido comprimido (${encoding.slice(0, 20)}) no permitido`);
        }
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        if (!contentTypes.some((c) => contentType.startsWith(c))) {
          res.destroy();
          return fail(`tipo de contenido no permitido: ${contentType.slice(0, 60) || "(ninguno)"}`);
        }
        const declared = Number(res.headers["content-length"] ?? NaN);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          return fail(`la respuesta supera ${maxBytes} bytes`);
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            res.destroy();
            fail(`la respuesta supera ${maxBytes} bytes`);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ url: url.href, status, contentType, bytes, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", () => fail("la conexión se cortó"));
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (signal.aborted) return fail(`sin respuesta completa en ${timeoutMs} ms`);
        if (err.code && /CERT|SSL|TLS|ALTNAME|SELF_SIGNED/i.test(err.code)) return fail("certificado TLS no válido para el host");
        fail("no se pudo conectar");
      });
      req.end();
    });
  }

  return {
    name: options.name ?? "http.get",
    description: `Hace un GET por HTTPS a: ${[...allow].join(", ")}${paths ? ` (rutas: ${paths.join(", ")})` : ""}. Sin query string${allowQuery ? " salvo permitida" : ""}. Devuelve el cuerpo como texto (máx. ${maxBytes} bytes).`,
    parameters: {
      type: "object",
      properties: { url: { type: "string", maxLength: MAX_URL, minLength: 9, pattern: "https://\\S+", description: "URL completa con https://" } },
      required: ["url"],
    },
    handler,
    timeoutMs: Math.min(120_000, timeoutMs + 1_000),
    maxResultBytes: Math.min(1_048_576, maxBytes * 2 + 1024),
    ...(options.maxCalls === undefined ? {} : { maxCalls: options.maxCalls }),
    ...(options.requiresApproval === undefined ? {} : { requiresApproval: options.requiresApproval }),
    traits: options.traits ?? { untrustedContent: true, egress: true },
  };
}
