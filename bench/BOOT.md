# Arranque con nono: de dónde salen los ~150 ms

Medición del paso 0 antes de diseñar un pool de procesos precalentados: ¿qué parte del
arranque es del sandbox, cuál de Node y cuál se puede quitar sin debilitar capas?

```sh
npm run build && node bench/boot.mjs     # RUNS=15 por defecto; nono en el PATH
```

## Resultados

Linux 6.18, Node 22.23.5 (binario de 123,5 MB), nono 0.83.0, 15 ejecuciones por caso,
con las mismas opciones de nono que `src/providers/nono.ts`.

| Caso | Mediana | Mínimo |
|---|---:|---:|
| `node -e 0` sin sandbox | 23 ms | 22 ms |
| `nono run` · `/bin/true` | 51 ms | 39 ms |
| `nono run` · `node -e 0` (**actual**) | **151 ms** | 139 ms |
| `nono run --no-audit` · `node -e 0` | 156 ms | 136 ms |
| `nono run` · `/bin/sh` → `exec node -e 0` | **62 ms** | 59 ms |
| `run()` completo, `bootMs` de la telemetría | 150 ms | |

Ni las opciones `--isolate` (`net`, `mounts` o ambas) ni `--no-audit` cambian el
resultado de forma medible.

## Causa: nono lee el binario entero en cada ejecución

`strace -f` muestra que el supervisor de `nono run`, antes de lanzar el programa, abre
`/opt/node22/bin/node` y lo lee completo: **15 094 lecturas de 8 KB, 123,5 MB**, en cada
ejecución. Lo usa para el `executable_identity` (SHA-256 del ejecutable) que guarda en su
registro de sesión (`session.json` en el directorio de auditoría). Lo hace también con
`--no-audit`.

Por eso el costo crece con el tamaño del programa: `/bin/true` agrega ~30 ms sobre el
sistema, `node` agrega ~130 ms. Si nono lanza `/bin/sh` (pequeño) y este hace `exec` de
Node, el arranque baja a 62 ms: **~90 ms de los ~150 ms son el hash del binario de Node.**

Otros costos fijos de `nono run`, menores: copia su propio binario (63 MB, con
`copy_file_range`) a un directorio temporal como helper del navegador, y escribe la
auditoría de la sesión con varios `fsync`. En este runner esos archivos van al `HOME`
temporal del proveedor y se borran al terminar, así que no se acumulan en el host.

## Opciones

| Opción | Ganancia estimada | Costo para la seguridad |
|---|---|---|
| **Pedir a nono una caché del hash** (por dispositivo, inodo, tamaño y mtime) o una opción para no calcularlo | ~90 ms | Ninguno. Es un cambio upstream: hay que abrir un issue en nono |
| Trampolín `/bin/sh -c 'exec "$0" "$@"' node …` | ~90 ms, ya medido | El `executable_identity` de nono registra `/bin/sh` en vez de Node. Este runner no usa esa auditoría (usa su propio log), pero agrega `/bin/sh` al camino de ejecución. Requiere decisión del mantenedor y actualizar THREAT-MODEL.md |
| Un binario de Node más pequeño | proporcional al tamaño | Ninguno, pero depende de cómo se instale Node |
| Pool de procesos precalentados de un solo uso | casi todo el arranque | Complejidad y una API nueva; ver la propuesta de diseño |
| `--no-audit` | no medible | Ninguno; no vale la pena |
| `nono wrap` (sin supervisor) | ~120 ms | **No:** no admite `--isolate`, así que se pierden el namespace de red y el `/tmp` privado |
