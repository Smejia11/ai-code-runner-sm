// Tests de httpGet contra un servidor HTTPS local con certificado generado por
// openssl. Cada defensa tiene su ataque: IPs privadas (directas, disfrazadas o
// incrustadas en IPv6), DNS rebinding, redirecciones, compresión, tipo de
// contenido, tamaño, lentitud, proxy del entorno y certificados.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { BlockList } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { CapabilityError, httpGet, readFiles, resolvePolicy, runAgentTask, ScriptedAgent } from "../../dist/agent.js";
import { createHttpGet, defaultBlockList, isBlockedAddress } from "../../dist/agent/capabilities/http-get.js";
import { tempLogDir } from "../helpers.mjs";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
const skip = hasOpenssl ? false : "openssl no está disponible para generar el certificado de prueba";

describe("isBlockedAddress", () => {
  const bl = defaultBlockList();
  test("bloquea loopback, privadas, link-local, metadatos, CGNAT, reservadas y sus formas IPv6", () => {
    const blocked = [
      "127.0.0.1", "127.8.9.10", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
      "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1",
      "::1", "::", "fd00::1", "fc00::1", "fe80::1", "ff02::1", "2001:db8::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a00:5", "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "2002:7f00:1::1", "2002:a9fe:a9fe::1",
      "no-es-ip", "",
    ];
    for (const ip of blocked) assert.equal(isBlockedAddress(ip, bl), true, ip);
  });
  test("deja pasar direcciones públicas", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8"]) {
      assert.equal(isBlockedAddress(ip, bl), false, ip);
    }
  });
});

describe("httpGet: configuración", () => {
  test("rechaza hosts que no son nombres exactos", () => {
    for (const allow of [[], ["*.example.com"], ["1.2.3.4"], ["https://example.com"], ["example.com:443"], ["localhost"], ["exa mple.com"], [42]]) {
      assert.throws(() => httpGet({ allow }), TypeError, JSON.stringify(allow));
    }
    assert.throws(() => httpGet({ allow: ["a.com"], paths: ["api"] }), TypeError);
    assert.throws(() => httpGet({ allow: ["a.com"], maxBytes: 0 }), TypeError);
    assert.throws(() => httpGet({ allow: ["a.com"], timeoutMs: 50 }), TypeError);
  });

  test("la API pública no acepta opciones internas", () => {
    assert.equal(httpGet.length, 1);
    const def = httpGet({ allow: ["docs.nodejs.org"] }, { blockList: new BlockList() });
    assert.equal(def.name, "http.get");
  });

  test("rasgos por defecto: contenido no confiable y salida de datos; con readFiles forma la tríada", () => {
    const def = httpGet({ allow: ["docs.nodejs.org"] });
    assert.deepEqual(def.traits, { untrustedContent: true, egress: true });
    const base = mkdtempSync(join(tmpdir(), "aicr-httpget-root-"));
    try {
      assert.throws(() => resolvePolicy({ provider: "nono", capabilities: [def, readFiles({ root: base })] }), /tríada letal/);
      resolvePolicy({ provider: "nono", capabilities: [def] });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("httpGet contra un servidor HTTPS local", { skip }, () => {
  let dir;
  let cert;
  let server;
  let proxy;
  let port;
  let proxyPort;
  const hits = [];
  let proxyHits = 0;
  let lookups = [];

  // 127.0.0.1 tiene que estar permitido para hablar con el servidor de prueba;
  // el resto de rangos privados sigue bloqueado.
  const testBlockList = () => {
    const b = new BlockList();
    for (const [n, p] of [["10.0.0.0", 8], ["169.254.0.0", 16], ["192.168.0.0", 16]]) b.addSubnet(n, p, "ipv4");
    b.addSubnet("fc00::", 7, "ipv6");
    return b;
  };
  const DNS = {
    "docs.test": ["127.0.0.1"],
    "otro.test": ["127.0.0.1"],
    "privado.test": ["10.0.0.5"],
    "metadatos.test": ["169.254.169.254"],
    "mixto.test": ["127.0.0.1", "10.0.0.5"],
    "v6.test": ["fd00::1"],
  };
  const lookup = async (host) => {
    lookups.push(host);
    const list = DNS[host];
    if (!list) throw new Error("ENOTFOUND");
    return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  const make = (opts = {}, internals = {}) =>
    createHttpGet({ allow: Object.keys(DNS), timeoutMs: 2_000, maxBytes: 1024, ...opts }, { lookup, blockList: testBlockList(), ca: cert, port, ...internals });
  const get = (def, url, signal = new AbortController().signal) => def.handler({ url }, { taskId: "t", callId: "c", signal });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "aicr-https-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      "-days", "1", "-subj", "/CN=docs.test", "-addext", "subjectAltName=DNS:docs.test,DNS:privado.test,DNS:mixto.test"], { stdio: "ignore" });
    cert = readFileSync(join(dir, "cert.pem"));
    server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
      hits.push({ path: req.url, host: req.headers.host, servername: req.socket.servername, encoding: req.headers["accept-encoding"] });
      // switch explícito: la ruta de la petición nunca elige qué función se llama
      // (CodeQL js/unvalidated-dynamic-method-call).
      switch (req.url.split("?")[0]) {
        case "/ok": { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end("hola desde docs.test"); break; }
        case "/json": { res.writeHead(200, { "content-type": "application/json" }); res.end('{"a":1}'); break; }
        case "/redirect": { res.writeHead(302, { location: `https://docs.test:${port}/ok` }); res.end(); break; }
        case "/meta-redirect": { res.writeHead(301, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); break; }
        case "/404": { res.writeHead(404, { "content-type": "text/plain" }); res.end("no"); break; }
        case "/png": { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.alloc(10)); break; }
        case "/gzip": { res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }); res.end(gzipSync("x".repeat(100_000))); break; }
        case "/big": { res.writeHead(200, { "content-type": "text/plain" }); let n = 0; const t = setInterval(() => { res.write("y".repeat(512)); if (++n > 20) { clearInterval(t); res.end(); } }, 5); break; }
        case "/big-declared": { res.writeHead(200, { "content-type": "text/plain", "content-length": "10000000" }); res.write("z"); break; }
        case "/slow": { res.writeHead(200, { "content-type": "text/plain" }); const t = setInterval(() => res.write("."), 300); res.on("close", () => clearInterval(t)); break; }
        default: res.writeHead(200, { "content-type": "text/plain" }); res.end("ruta " + req.url);
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    proxy = createHttpServer((_req, res) => { proxyHits++; res.end(); });
    proxy.on("connect", (_req, socket) => { proxyHits++; socket.destroy(); });
    await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
    proxyPort = proxy.address().port;
  });
  after(() => {
    server?.closeAllConnections?.();
    server?.close();
    proxy?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("lee una página permitida: SNI y Host del dominio, sin compresión", async () => {
    hits.length = 0;
    const r = await get(make(), "https://docs.test/ok");
    assert.equal(r.status, 200);
    assert.equal(r.body, "hola desde docs.test");
    assert.equal(r.contentType, "text/plain; charset=utf-8");
    assert.deepEqual(hits[0], { path: "/ok", host: "docs.test", servername: "docs.test", encoding: "identity" });
  });

  test("rechaza URLs fuera de la regla antes de resolver o conectar", async () => {
    lookups = [];
    hits.length = 0;
    const cases = {
      "http://docs.test/ok": /solo se permite https/,
      "https://usuario:clave@docs.test/ok": /usuario ni contraseña/,
      "https://docs.test:8443/ok": /puerto/,
      "https://127.0.0.1/ok": /direcciones IP/,
      "https://2130706433/ok": /direcciones IP/,
      "https://0x7f.1/ok": /direcciones IP/,
      "https://[::1]/ok": /direcciones IP/,
      "https://[::ffff:127.0.0.1]/ok": /direcciones IP/,
      "https://evil.test/ok": /host no permitido/,
      "https://docs.test.evil.test/ok": /host no permitido/,
      "https://docs.test./ok": /host no permitido/,
      "https://docs.test/ok?dato=secreto": /query string/,
      ["https://docs.test/" + "a".repeat(2100)]: /supera 2048/,
      "no es una url": /espacios/,
      "nada": /URL inválida/,
    };
    for (const [url, expected] of Object.entries(cases)) {
      await assert.rejects(get(make(), url), (e) => e instanceof CapabilityError && expected.test(e.message), url);
    }
    assert.deepEqual(lookups, []);
    assert.equal(hits.length, 0);
  });

  test("el servidor de prueba no despacha rutas heredadas de Object.prototype", async () => {
    for (const path of ["/constructor", "/toString", "/__proto__"]) {
      assert.equal((await get(make(), `https://docs.test${path}`)).body, `ruta ${path}`);
    }
  });

  test("paths no se puede saltar con codificaciones que el servidor decodifica", async () => {
    lookups = [];
    const api = make({ paths: ["/api/"] });
    const bypasses = {
      "https://docs.test/api/%2F..%2Fsecret": /codificados/,
      "https://docs.test/api/..%2Fsecret": /codificados/,
      "https://docs.test/api/%2f..%2fsecret": /codificados/,
      "https://docs.test/api/%5C..%5Csecret": /codificados/,
      "https://docs.test/api/%252e%252e/secret": /codificados/,
      "https://docs.test/api/%2e./secret": /ruta no permitida/,
      "https://docs.test/api/x%00": /codificados/,
      "https://docs.test/api/..;/secret": /segmentos/,
      "https://docs.test/api/.;x/secret": /segmentos/,
      "https://docs.test/api/../secret": /ruta no permitida/,
      "https://docs.test/api\\..\\secret": /ruta no permitida/,
    };
    for (const [url, expected] of Object.entries(bypasses)) {
      await assert.rejects(get(api, url), (e) => e instanceof CapabilityError && expected.test(e.message), url);
    }
    assert.deepEqual(lookups, []);
    // Un prefijo sin "/" final coincide por segmento completo, no por texto.
    const sinBarra = make({ paths: ["/api"] });
    await assert.rejects(get(sinBarra, "https://docs.test/api-admin/borrar"), /ruta no permitida/);
    assert.equal((await get(sinBarra, "https://docs.test/api")).body, "ruta /api");
    assert.equal((await get(sinBarra, "https://docs.test/api/v1")).body, "ruta /api/v1");
    // Codificaciones legítimas (espacios, tildes) siguen funcionando.
    assert.equal((await get(api, "https://docs.test/api/mi%20doc%C3%B1")).body, "ruta /api/mi%20doc%C3%B1");
  });

  test("tabs y saltos de línea se rechazan, no se eliminan en silencio", async () => {
    const tab = String.fromCharCode(9);
    const nl = String.fromCharCode(10);
    for (const url of [`https://docs.test/o${nl}k`, `https://docs.test/ok${tab}?x=1`, `https://docs.test/o k`]) {
      await assert.rejects(get(make(), url), /espacios ni caracteres de control/, JSON.stringify(url));
    }
  });

  test("prefijos de ruta y query opcionales", async () => {
    await assert.rejects(get(make({ paths: ["/api/"] }), "https://docs.test/ok"), /ruta no permitida/);
    assert.equal((await get(make({ paths: ["/api/"] }), "https://docs.test/api/x")).body, "ruta /api/x");
    assert.equal((await get(make({ allowQuery: true }), "https://docs.test/q?x=1")).body, "ruta /q?x=1");
  });

  test("un host que resuelve a una IP privada o de metadatos no se consulta", async () => {
    hits.length = 0;
    for (const host of ["privado.test", "metadatos.test", "mixto.test", "v6.test"]) {
      await assert.rejects(get(make(), `https://${host}/ok`), /dirección privada o reservada/, host);
    }
    assert.equal(hits.length, 0);
    // Con la lista real, también 127.0.0.1 (docs.test) queda bloqueado.
    await assert.rejects(get(make({}, { blockList: defaultBlockList() }), "https://docs.test/ok"), /privada o reservada/);
  });

  test("DNS rebinding: se resuelve una sola vez y se conecta a esa IP", async () => {
    let calls = 0;
    const rebinding = async () => {
      calls++;
      // Primera respuesta pública (para el test, 127.0.0.1 permitido); las siguientes, privadas.
      return calls === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.5", family: 4 }];
    };
    const r = await get(make({}, { lookup: rebinding }), "https://docs.test/ok");
    assert.equal(r.status, 200);
    assert.equal(calls, 1, "si https resolviera otra vez, un rebinding podría cambiar el destino");
  });

  test("redirecciones: no se siguen, ni a otra ruta permitida ni a los metadatos", async () => {
    hits.length = 0;
    await assert.rejects(get(make(), "https://docs.test/redirect"), /redirección \(302\)/);
    await assert.rejects(get(make(), "https://docs.test/meta-redirect"), /redirección \(301\)/);
    assert.deepEqual(hits.map((h) => h.path), ["/redirect", "/meta-redirect"]);
  });

  test("estado, tipo de contenido y compresión", async () => {
    await assert.rejects(get(make(), "https://docs.test/404"), /HTTP 404/);
    await assert.rejects(get(make(), "https://docs.test/png"), /tipo de contenido no permitido: image\/png/);
    await assert.rejects(get(make(), "https://docs.test/gzip"), /comprimido \(gzip\)/);
    assert.equal((await get(make(), "https://docs.test/json")).body, '{"a":1}');
  });

  test("tamaño: se corta mientras se lee y por la cabecera declarada", async () => {
    await assert.rejects(get(make(), "https://docs.test/big"), /supera 1024 bytes/);
    await assert.rejects(get(make(), "https://docs.test/big-declared"), /supera 1024 bytes/);
  });

  test("respuesta lenta: el timeout es total, no por paquete", async () => {
    const started = Date.now();
    await assert.rejects(get(make({ timeoutMs: 700 }), "https://docs.test/slow"), /sin respuesta completa en 700 ms/);
    assert.ok(Date.now() - started < 2_000);
  });

  test("el abort del orquestador corta la petición", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    await assert.rejects(get(make({ timeoutMs: 5_000 }), "https://docs.test/slow", ac.signal), CapabilityError);
  });

  test("TLS: sin confiar en el certificado, o con un certificado de otro host, no conecta", async () => {
    await assert.rejects(get(make({}, { ca: undefined }), "https://docs.test/ok"), /certificado TLS no válido/);
    await assert.rejects(get(make(), "https://otro.test/ok"), /certificado TLS no válido/);
  });

  test("el proxy del entorno se ignora", async () => {
    const script = `
      import { createHttpGet } from ${JSON.stringify(join(import.meta.dirname, "../../dist/agent/capabilities/http-get.js"))};
      import { BlockList } from "node:net";
      const def = createHttpGet({ allow: ["docs.test"], timeoutMs: 3000 }, {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        blockList: new BlockList(),
        ca: ${JSON.stringify(cert.toString())},
        port: ${port},
      });
      const r = await def.handler({ url: "https://docs.test/ok" }, { signal: new AbortController().signal });
      console.log(r.body);`;
    proxyHits = 0;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    // Asíncrono: el servidor de prueba vive en este proceso y tiene que poder responder.
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(stdout.trim(), "hola desde docs.test");
    assert.equal(proxyHits, 0);
  });

  test("dentro del ciclo del agente: la petición queda auditada y el contenido vuelve delimitado", async () => {
    const def = make();
    const agent = new ScriptedAgent([
      "```capability\n" + JSON.stringify({ name: "http.get", args: { url: "https://docs.test/ok" } }) + "\n```",
      (turn) => {
        assert.equal(turn.previous.status, "ok");
        assert.match(turn.previous.result, /hola desde docs\.test/);
        return "sin código";
      },
    ]);
    const r = await runAgentTask({ instruction: "x", agent, policy: { provider: "nono", maxIterations: 1, capabilities: [def] }, logDir: tempLogDir() });
    assert.equal(r.capabilityCalls[0].status, "ok");
    assert.match(r.capabilityCalls[0].resultSha256, /^[0-9a-f]{64}$/);
  });
});
