# Changelog

## 0.6.0 — 2026-12-23

### Nuevo

- **Pool de procesos precalentados:** `createPool({ provider, size, idleMs, env, memoryMb })`
  mantiene procesos de un solo uso con nono y Node ya arrancados. `pool.run()` acepta las
  mismas opciones que `run()` y baja la latencia de ~156 ms a ~21 ms cuando hay un proceso
  listo (`bench/POOL.md`). Con `testFiles`, otra configuración o sin procesos libres corre en
  frío. Ver THREAT-MODEL.md. La telemetría incluye `warm` y el log, `warm: true`.
- **Visor de procesos:** `ai-runner ps` muestra los procesos de sandbox en ejecución (estado,
  tiempo, memoria y `logId`), con `--watch` y `--json`. Para eso, cada host anota sus procesos
  en `~/.ai-code-runner/ps`, solo con metadatos. Ver THREAT-MODEL.md.
- **Telemetría:** `phases.queueMs`, la espera por un turno de arranque.
- **Medición del arranque** en `bench/boot.mjs` y `bench/BOOT.md`.

### Cambiado

- **Muchas ejecuciones a la vez ya no congelan al host.** Los archivos de trabajo se crean y
  borran de forma asíncrona, y arranca como máximo un sandbox por CPU a la vez; el resto
  espera en cola, sin contar para `timeoutMs` ni `durationMs`. Con 50 simultáneas, la pausa
  más larga del event loop baja de ~2 s a ~20 ms (`bench/event-loop.mjs`).

### Corregido

- **Seguridad: cada timeout dejaba 61 MB en `/tmp`** (`nono-browser-*`), también al superar el
  límite de salida o cerrar un pool. Código con un bucle infinito podía llenar el disco. Los
  archivos temporales de nono van ahora a un directorio propio que se borra siempre. Las
  carpetas de versiones anteriores se pueden borrar con nono detenido.
- **Seguridad: nono podía borrar `/dev/null` del host** si corría como root con el disco lleno,
  o con un `env.TMPDIR` inexistente. Ahora la ejecución termina en `sandbox_error` antes de que
  eso ocurra. Ver THREAT-MODEL.md.

## 0.5.0 — 2026-12-19

### Nuevo

- **Telemetría:** `run({ onTelemetry })` recibe, al terminar cada ejecución, un objeto
  congelado `RunTelemetry` con estado, límite alcanzado, código de salida, bytes de salida y
  la duración de cada fase (`prepareMs`, `bootMs`, `executeMs`, `sandboxMs`, `cleanupMs`,
  `logMs`, `totalMs`). `bootMs` separa el arranque del sandbox y de Node del tiempo del
  código. Nunca incluye código, salida, nombres de archivo ni entorno; no envía nada por red.
  Un callback que falla no cambia el resultado. Ver THREAT-MODEL.md.
- **Ejemplo de OpenTelemetry** en `examples/otel-telemetry.mjs`: convierte `RunTelemetry` en
  un span `aicr.run` e histogramas en segundos según las convenciones semánticas, con el
  tracer y el meter de la aplicación. Sin dependencias nuevas.

## 0.4.1 — 2026-12-15

### Seguridad

- **Corregido: el código podía conectarse a sockets Unix del host** (Node 22 y 24). En 0.4.0
  y anteriores, el código ejecutado con `nono` llegaba a sockets fuera de `/tmp`, como
  `/run/docker.sock`, el bus de D-Bus del usuario, sockets de bases de datos o, en WSL2, el
  socket de interop que ejecuta programas de Windows, si el proceso tenía permiso sobre ellos.
  Ni `--block-net` ni Landlock (antes de ABI 9) ni el Permission Model de Node 22/24 cubren
  esos sockets. Ahora el archivo de arranque bloquea `net.Socket#connect` a rutas Unix y
  sockets abstractos antes de que corra el código; con `--permission`, `process.binding`
  está denegado y no se puede saltar por debajo. En Node ≥ 25, el Permission Model ya lo
  bloqueaba. Se recomienda Node ≥ 25 en producción.

### Otros cambios

- **Benchmark** frente a secure-eval-worker en `bench/` (reproducible, con resultados y
  metodología). Resumen en `docs/comparison.md`.
- **Hallazgo documentado:** solo con nono, el código puede leer rutas del sistema (`/etc`,
  `/proc`). Con las capas por defecto, `node --permission` las bloquea. Nuevo test de ataque
  para `/etc`, `/proc` y `/sys`, y un test que mantiene visible la limitación de nono solo.
- **Rendimiento:** `appendLog` lee solo el final del log para encadenar la entrada nueva.
  Antes leía el archivo completo en cada ejecución, así que el costo crecía con el log
  (0,75 ms con 1 000 entradas, 4,6 ms con 10 000; cuadrático en total). Ahora es constante
  (~0,03 ms con 50 000 entradas). Encontrado al medir memoria en ejecuciones largas.

## 0.4.0 — 2026-12-15

Primera versión con los tres pilares: aislamiento de sistema operativo, capacidades
controladas y auditoría verificable. Sin cambios que rompan la API.


- **`httpGet({ allow })`**: capacidad `http.get`, GET por HTTPS a hosts exactos.
  - Solo `https:`, sin puerto, sin usuario ni contraseña, sin IPs literales (incluidas las
    disfrazadas como `2130706433` o `0x7f.1`).
  - DNS resuelto una sola vez; si alguna dirección es privada o reservada (también en
    formas IPv6 como `::ffff:`, `64:ff9b::` o `2002::`) no se consulta. La conexión va a
    esa IP con SNI y verificación del certificado, así el DNS rebinding no cambia el destino.
  - Sin redirecciones, sin compresión, sin proxy del entorno, sin query por defecto,
    prefijos de ruta opcionales, tipo de contenido y tamaño acotados, timeout total.
  - Con `paths`, la ruta se valida como la leerá el servidor: se rechazan separadores,
    puntos, `%` y `;` codificados (`%2F`, `%5C`, `%252e`), segmentos `..;` y los prefijos
    coinciden por segmento completo. Espacios y controles se rechazan antes de parsear.
  - Rasgos por defecto `untrustedContent` y `egress`: junto a `readFiles` activa la regla de
    la tríada letal.

- **Capacidades controladas** para agentes (ADR 0002): operaciones que quien llama otorga
  en `policy.capabilities` y que corren en el orquestador, nunca en el sandbox.
  - El agente las pide con un bloque ```` ```capability ```` (JSON); una respuesta es
    código o una petición, nunca las dos.
  - Cada llamada pasa por: otorgada → cuota → argumentos contra el esquema → aprobación
    (`approveCapability`) → handler con timeout → resultado JSON acotado.
  - Validador de argumentos propio, sin dependencias (`compileSchema`, `validateArgs`).
  - **Regla de la tríada letal:** una política que junta datos privados, contenido no
    confiable y salida de datos se rechaza salvo `allowLethalTrifecta: true`.
  - Los resultados vuelven al modelo saneados y delimitados, y llegan al código como
    `./capability-results.json`. Solo los mensajes de `CapabilityError` llegan al modelo.
  - Auditoría `capability_call` con hashes de argumentos y resultado.
  - `readFiles({ root })`: capacidad `files.read` de solo lectura confinada a un directorio.
- `AgentTurn` incluye `turn`, `capabilities` y `capabilityCallsLeft`; `AgentTaskResult`
  incluye `capabilityCalls`. Cambios que solo agregan.
- `ROADMAP.md`: criterios públicos para la versión 1.0.

## 0.3.0 — 2026-12-15

- **Ciclo de agentes de IA** en un punto de entrada nuevo, `ai-code-runner-sm/agent`:
  `runAgentTask()` hace generar → ejecutar → analizar → corregir hasta tener éxito o llegar
  a un límite (`maxIterations`, `maxTotalMs`, `agentTimeoutMs`, código repetido).
  - El modelo solo devuelve texto: no tiene herramientas, no cambia la política (validada
    y congelada) y no escribe el log.
  - El código se ejecuta solo con `run()` en `nono` o `e2b`; `local-unsafe` se rechaza.
  - Tests de aceptación del usuario (`policy.acceptanceTests`) para decidir el éxito.
  - La salida vuelve al modelo saneada, recortada, con los valores de `policy.env`
    ocultos y delimitada con un nonce aleatorio.
  - Auditoría con cadena de hashes propia (`agent-audit.jsonl`): guarda el SHA-256 del
    código, no el código. `getTaskHistory()` verifica la cadena antes de leer.
  - Compuerta humana opcional `approve(code, info)`.
  - `ScriptedAgent` para tests; adaptadores de ejemplo para Anthropic y APIs compatibles
    con OpenAI en `examples/` (con `fetch`, sin SDK, fuera del paquete).
- `run()` acepta `files`: módulos extra junto a `code` o `testFiles`, sin rutas.
- Sin cambios en la API existente.
- Documentación: posicionamiento como motor de ejecución segura para agentes de IA
  (README y `ROADMAP.md`), comparación con secure-eval-worker (`docs/comparison.md`) y
  ADR 0001 del orquestador. Nueva descripción y keywords del paquete en npm.

## 0.2.0 — 2026-12-14

**Cambio que puede romper:** `run()` y el CLI rechazan con `TypeError` (CLI: código 64)
los límites que no sean enteros dentro de su rango y los nombres de test que empiezan
con `-`. Antes se aceptaban y desactivaban o rompían el límite en silencio.

- Badges de CI, CodeQL, fuzzing, OpenSSF Scorecard, npm y licencia en el README.
- **Fuzzing** con [fast-check](https://fast-check.dev) en `test/fuzz/` sobre la validación,
  la clasificación del resultado y el log. Corre en cada PR y, con 50 veces más casos,
  cada semana (`.github/workflows/fuzz.yml`).
- Correcciones de lo que encontró el fuzzing:
  - Se rechazan nombres de test que empiezan con `-` (como `--.test.mjs`), que `node`
    leería como una opción.
  - Los límites se validan: deben ser enteros dentro de su rango. Antes, valores como
    `maxOutputBytes: NaN` o `Infinity` desactivaban el límite de salida en silencio, y
    `timeoutMs` por encima de 2^31 − 1 hacía que el timeout saltara en 1 ms.
  - `verifyLog()` ya no lanza con líneas mal formadas (`null`, sin `entry`): devuelve
    `valid: false`. `appendLog()` no encadena sobre un log corrupto.
  - `verifyLog()` acepta `{ expectedHead }` y devuelve `head`, para detectar un log
    truncado o reescrito. Sin ese ancla no se puede detectar, y ahora está documentado.

## 0.1.1 — 2026-12-14

- Primera versión publicada desde GitHub Actions con **trusted publishing** (OIDC),
  **provenance** y SBOM CycloneDX adjunto al release.
- Lista blanca de dependencias (`.github/allowed-dependencies.json`) verificada en CI.
- `CODEOWNERS` para las partes sensibles del repositorio.
- Sin cambios en la API ni en el comportamiento del sandbox respecto a 0.1.0.

## 0.1.0 — 2026-12-14

- Versión inicial: `run()` y CLI `ai-runner` con proveedores `nono`, `e2b` y
  `local-unsafe`; límites de tiempo, heap y salida; log append-only con cadena de
  hashes y `verifyLog()`. Publicada manualmente (sin provenance).
