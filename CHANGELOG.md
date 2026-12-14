# Changelog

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
