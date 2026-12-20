# Pool de procesos precalentados: ¿vale la pena?

Compara `run()` en frío con `pool.run()` (`createPool`). Ver el diseño y sus riesgos en
[THREAT-MODEL.md](../THREAT-MODEL.md#warm-pool-createpool).

```sh
npm run build && node bench/pool.mjs        # N=40, C=8, R=5 por defecto; nono en el PATH
```

## Resultados

Linux 6.18, 4 CPU, Node 22.23.5, nono 0.83.0. Código: un bucle de 1e6 iteraciones (~10 ms).

**1. Latencia secuencial** (total de `run()`, incluye escribir archivos y el log)

| | Total (mediana · p95) | `bootMs` (mediana · p95) |
|---|---:|---:|
| Frío | 156 ms · 202 ms | 138 ms · 181 ms |
| Pool lleno (`size: 2`) | **21 ms · 27 ms** | **2 ms · 2 ms** |
| Pool sin esperar al reemplazo | 43 ms · 150 ms | 27 ms · 130 ms |

Con el pool lleno, la latencia baja unas **7 veces**. Si las ejecuciones llegan más rápido de
lo que el pool repone procesos (~150 ms cada uno), algunas toman un proceso que todavía
arranca: la mediana sigue baja, pero el p95 vuelve a parecerse al de frío.

**2. Ráfagas de 8 ejecuciones simultáneas** (5 rondas)

| | Ejecuciones/s |
|---|---:|
| Frío | 23,0 |
| Pool `size: 2` | 23,7 |
| Pool `size: 8` | 26,5 |

Con la CPU saturada, el pool casi no mejora el rendimiento: el arranque se sigue pagando, solo
que antes de la ejecución. El pool mueve el costo fuera del camino crítico; no lo elimina.

**3. Memoria del host con el pool en espera**

| `size` | Procesos | RSS total | PSS total | PSS por proceso caliente |
|---:|---:|---:|---:|---:|
| 1 | 2 | 58 MB | 40 MB | 40 MB |
| 4 | 8 | 232 MB | 79 MB | 20 MB |
| 8 | 16 | 462 MB | 120 MB | 15 MB |

Cada proceso caliente son dos procesos (supervisor de nono y Node). El RSS (~58 MB cada uno)
cuenta páginas compartidas varias veces; el PSS reparte las compartidas y se acerca al costo
real: **~15–20 MB por proceso** con varios en espera.

## Conclusión

- **Sí vale la pena** cuando importa la latencia de cada ejecución y llegan con pausas
  entre ellas: un agente que ejecuta, lee el resultado y vuelve a ejecutar, o una API que
  responde a personas. Baja de ~156 a ~21 ms.
- **No ayuda** a procesar más ejecuciones por segundo con la CPU llena: para eso hacen falta
  más núcleos, o reducir el arranque en sí (ver [BOOT.md](./BOOT.md): ~90 ms son el hash del
  binario que calcula nono).
- **Tamaño:** con `size` igual a las ejecuciones simultáneas esperadas, cada una encuentra un
  proceso listo. `idleMs` (60 s por defecto) libera la memoria cuando no hay actividad.
