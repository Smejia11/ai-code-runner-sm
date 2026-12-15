# Releasing

Publicación en npm con **trusted publishing** (OIDC) y **provenance**: no hay tokens
de npm guardados en el repositorio.

## Una sola vez

1. **npm → paquete → Settings → Trusted publishing → GitHub Actions**:
   - Organization or user: `Smejia11`
   - Repository: `ai-code-runner-sm`
   - Workflow filename: `release.yml`
   - Environment name: `Npm`
2. **GitHub → Settings → Environments → New environment `Npm`**, con
   *Required reviewers* (tú) y *Deployment branches and tags* limitado a tags `v*`.
   Así cada publicación necesita tu aprobación manual.
3. Si npm no deja configurar trusted publishing antes de que el paquete exista,
   la primera versión se publica a mano (ver abajo) y luego se configura el paso 1.

## Cada versión

1. En una rama, sube la versión: `npm version patch|minor|major --no-git-tag-version`,
   actualiza el CHANGELOG y la versión del **badge de Socket** en el README
   (`badge.socket.dev/npm/package/ai-code-runner-sm/X.Y.Z`), y abre un PR. Merge con squash cuando pase todo.
2. En GitHub, **Releases → Draft a new release**, tag `vX.Y.Z` (igual a `package.json`)
   sobre `main`, y **Publish release**.
3. Aprueba el deployment del environment `Npm` cuando lo pida.
4. El workflow corre lint, tipos y tests con nono, publica con provenance, verifica
   la atestación en el registry y adjunta el SBOM CycloneDX al release.

## Primera publicación manual (solo si hace falta)

```bash
git checkout main && git pull
npm ci --ignore-scripts && npm run lint && npm run typecheck && npm test
npm publish --access public   # pide tu 2FA; esta versión NO tendrá provenance
```

Después configura trusted publishing y publica las siguientes versiones con el workflow.
