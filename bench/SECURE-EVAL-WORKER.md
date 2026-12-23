# Comparación con secure-eval-worker

[`secure-eval-worker`](https://www.npmjs.com/package/secure-eval-worker), de Matteo Collina,
ejecuta JavaScript no confiable en *worker threads* con el Permission Model de Node. Esta
librería usa un proceso aparte con aislamiento del sistema operativo (nono).

```sh
npm run build
npm install --no-save --ignore-scripts secure-eval-worker@0.2.0   # no es dependencia del proyecto
node bench/secure-eval-worker.mjs                                 # nono en el PATH
```

Necesita una versión de Node que `secure-eval-worker` haya revisado; si no, se niega a
arrancar, a propósito. La 0.2.0 declara Node 26.5.1 a 26.x: aquí funcionó con 26.9.0, y no con
26.10.0 ni 26.15.1.

## Resultados (2026-12-23)

Linux 6.18, 4 CPU, Node 26.9.0 para ambas, `secure-eval-worker` 0.2.0, esta librería 0.6.0 con
nono 0.83.0. Rangos de dos corridas completas.

**1. Latencia** (mediana de 30 ejecuciones alternadas)

| | Código trivial | ~50 ms de CPU |
|---|---:|---:|
| `secure-eval-worker` | 114–115 ms | 161–163 ms |
| `run()` en frío | 220–222 ms | 263 ms |
| `pool.run()` con un proceso listo | **23–24 ms** | **78–80 ms** |

**2. Carga continua** (4 a la vez, ejecuciones por segundo)

| | Código trivial | ~50 ms de CPU |
|---|---:|---:|
| `secure-eval-worker` | **23–26** | **17–19** |
| `run()` en frío | 17–18 | 13–14 |
| `pool.run()` | 18–20 | 13–15 |

## Lectura

- **El pool gana en latencia** porque el arranque se pagó antes. `secure-eval-worker` crea un
  worker nuevo en cada `runUntrustedCode()`. Sus sesiones persistentes no se miden: reutilizan
  el worker entre mensajes, y aquí cada ejecución parte de cero.
- **`secure-eval-worker` gana con carga continua:** arrancar un hilo cuesta menos CPU que
  arrancar un proceso con nono, y el pool no alcanza a reponerse.
- **No dan el mismo aislamiento.** Su README indica que los workers comparten proceso con el
  host, que no son una frontera completa contra código malicioso y que conviene ponerlos dentro
  de un proceso o contenedor aislado. Ver [THREAT-MODEL.md](../THREAT-MODEL.md) para lo que
  cubre y no cubre esta librería.
- La suya no necesita instalar nono y permite dar al código funciones concretas del host.

Las cifras dependen de la máquina: sirven para comparar entre sí, no como valores absolutos.
