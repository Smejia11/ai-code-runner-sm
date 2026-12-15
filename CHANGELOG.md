# Changelog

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
