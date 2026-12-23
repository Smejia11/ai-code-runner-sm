# Benchmark: ai-code-runner-sm vs secure-eval-worker

> Start-up breakdown with nono (where the ~150 ms come from): [BOOT.md](./BOOT.md).
> Warm pool (`createPool`) latency, throughput and memory: [POOL.md](./POOL.md).

Reproducible comparison of per-execution latency, throughput and host memory between
`ai-code-runner-sm` (separate process, OS sandbox) and
[`secure-eval-worker`](https://github.com/platformatic/secure-eval-worker) (worker thread in
the host process, Node Permission Model and JavaScript hardening).

**They protect different things.** Speed says nothing about which one is safer for a given
workload; see [docs/comparison.md](../docs/comparison.md).

## How to run

```sh
npm run build                    # at the repository root
cd bench && npm ci --ignore-scripts
# Node 26.5.1–26.9.0: secure-eval-worker 0.2.0 fails closed on later 26.x versions
# ("Unreviewed Node capability surface"), by design.
N=30 npm run bench > results.json
node --no-warnings pool-vs-worker.mjs   # with createPool() and sustained load

# Follow-up experiments (results below)
node --expose-gc --no-warnings experiments.mjs cpu          # CPU sweep, compute timed from inside
node --expose-gc --no-warnings experiments.mjs concurrency  # 1, 2, 4 and 8 concurrent
node --expose-gc --no-warnings experiments.mjs memory       # host RSS over 1,000 / 500 runs, after GC
```

`nono` must be on `PATH`. The script checks that every runner returns the same result before
measuring, warms up 3 times, then measures `N` sequential executions per scenario.

## Scenarios

| Scenario | What runs |
|---|---|
| `trivial` | `return 42` / `console.log(42)` |
| `cpu` | sum of `Math.sqrt(i)` for 5 million values |
| `throughput` | 40 trivial executions, 4 at a time (secure-eval-worker's default admission limit) |
| `hostRssDeltaMb` | growth of the benchmark process RSS during the runner's scenarios (child processes are not counted; see experiment 3 for a GC-controlled measurement) |

Runners: `secure-eval-worker`, `ai-code-runner-sm` with `nono` (default layers), and
`ai-code-runner-sm` with `local-unsafe` as a reference for the cost of spawning `node` alone.

## Results (2026-12-15)

Raw data: [results/2026-12-15-base.json](./results/2026-12-15-base.json). Linux 6.18, 2 vCPU, 8 GB,
Node 26.8.1, nono 0.83.0, secure-eval-worker 0.2.0, ai-code-runner-sm at 0.4.0, `N=30`.

| | secure-eval-worker | ai-code-runner-sm (nono) | Process only (reference) |
|---|---|---|---|
| Trivial, p50 / p95 | 125 / 163 ms | 218 / 235 ms | 39 / 44 ms |
| CPU, p50 | 157 ms | 235 ms | 51 ms |
| Throughput (40 runs, 4 concurrent) | 10.6 /s | 8.9 /s | 55 /s |
| Host RSS growth | +70 MB | ~0 MB | ~0 MB |

## Where ai-code-runner-sm's time goes

Measured separately on the same machine (medians):

| Step | Time |
|---|---|
| `node -e ''` alone | ~27 ms |
| `node` startup measured from inside, with and without nono | ~25 ms vs ~19 ms |
| `nono run … /bin/true` | ~46 ms |
| `nono run … node -e ''` | ~175 ms |
| ai-code-runner-sm on top (work dir, files, hash-chained log) | ~33 ms |

`node` itself is barely slower inside the sandbox. Most of the cost is nono's setup: **nono
0.83 reads the whole executable before running it** (117.8 MB for `node`: 15,092 reads of 8
KiB, traced with `strace`), which takes about 100 ms. `--no-audit`, `--no-audit-integrity`,
`--trust-override` and `--sandbox-policy` do not change it. This is reported as an upstream
improvement opportunity; it is not something this library can skip safely.

## Follow-up experiments

Three hypotheses came out of the first results; each was tested on the same machine.

**1. "The same computation runs slower inside secure-eval-worker." Refuted.** Timing the loop
from inside the code (`performance.now()` around it) gives the same compute time everywhere;
the earlier estimate came from subtracting two noisy medians.
([data](./results/2026-12-15-cpu-sweep.json), `N=10`)

| Work (`Math.sqrt` iterations) | Compute, all three | secure-eval-worker total | ai-code-runner-sm total | Difference |
|---|---|---|---|---|
| 4 M | ~9 ms | 166 ms | 228 ms | +37% |
| 20 M | ~38 ms | 191 ms | 253 ms | +32% |
| 40 M | ~78 ms | 227 ms | 296 ms | +30% |
| 200 M | ~390 ms | 554 ms | 601 ms | **+8%** |

The gap is a fixed startup cost, so it matters less as the work grows.

**2. "Under load the gap shrinks." Confirmed.** 24 trivial runs at each level
([data](./results/2026-12-15-concurrency.json)):

| Concurrent | secure-eval-worker | ai-code-runner-sm (nono) | Difference |
|---|---|---|---|
| 1 | 6.5 /s | 4.5 /s | 44% |
| 2 | 10.0 /s | 8.8 /s | 14% |
| 4 | 10.0 /s | 8.3 /s | 20% |
| 8 | 9.6 /s | 9.2 /s | **4%** |

Both saturate the 2 vCPU at about 9–10 runs per second.

**3. "secure-eval-worker leaks memory in long runs." Refuted.** After a forced GC every 100
runs, the host RSS rises from 61 to ~98 MB during the first 100 runs and then stays at ~100 MB
up to 1,000 runs: a one-time cost, not a leak ([data](./results/2026-12-15-memory.json)).

The same experiment found a real problem in **ai-code-runner-sm**: `appendLog` read the whole
log file on every run to find its last line, so each run got slower as the log grew (0.75 ms
with 1,000 entries, 4.6 ms with 10,000). Fixed separately: it now reads only the end of the
file (~0.03 ms with 50,000 entries).

## Conclusion

**For AI agents, the extra isolation costs little.** `ai-code-runner-sm` adds a fixed
50–90 ms per execution compared with `secure-eval-worker`. That is 4–20% fewer executions per
second under concurrency, and 8% more time on a 400 ms computation. In an agent loop, each
iteration waits for a model call that usually takes seconds, so the difference is a small
fraction of every turn.

What that cost buys:

- **A boundary enforced by the operating system**, not only inside Node: a bug in Node or V8
  that escapes the JavaScript hardening still hits Landlock and namespaces (or a microVM with
  `e2b`). `secure-eval-worker`'s own documentation recommends adding such an outer boundary
  for hostile code.
- **A host process that untrusted code cannot touch:** the code runs in child processes that
  exit after each run. (`secure-eval-worker` takes ~38 MB once for its workers and then stays
  flat; it does not leak.)
- **No Node version pinning:** it runs on Node 22, 24 and 26, while `secure-eval-worker`
  0.2.0 refuses Node versions it has not reviewed.

**When the difference does matter:** workloads that run thousands of short evaluations per
second, such as rules or expressions evaluated on every request. There, a worker in the
same process is the better fit, ideally inside an OS sandbox or container.

About half of the remaining gap is `nono` reading the whole `node` executable on every start
(~100 ms). If that improves upstream, the difference shrinks accordingly.

## With the warm pool (2026-12-23)

The results above are from 0.4.0, without `createPool()`. This run compares 0.6.0 on another
machine: Linux 6.18, **4 CPUs**, Node 26.9.0 (checksum verified), nono 0.83.0,
secure-eval-worker 0.2.0. Script: `pool-vs-worker.mjs`; ranges over two full runs.

| | secure-eval-worker | `run()` | `pool.run()`, process ready |
|---|---|---|---|
| Trivial, p50 (`N=30`) | 114–115 ms | 220–222 ms | **23–24 ms** |
| ~50 ms of CPU, p50 (`N=30`) | 161–163 ms | 263 ms | **78–80 ms** |
| Trivial, 4 concurrent, sustained | **23–26 /s** | 17–18 /s | 18–20 /s |
| ~50 ms of CPU, 4 concurrent, sustained | **17–19 /s** | 13–14 /s | 13–15 /s |

- **Latency: the pool is about 5 times faster**, because start-up was paid before the code
  arrived. With no process ready, a run takes as long as `run()`.
- **Sustained load: secure-eval-worker does more.** `run()` completes 26–32% fewer executions
  per second and the pool 20–25% fewer: it cannot refill fast enough.
- **The gap without the pool is larger here** than in the results above (~100 ms instead of
  50–90 ms, and 26–32% instead of 4–20%). The machine, the CPU count, the versions and the
  sustained load all changed, so this run does not tell which one causes it.
- secure-eval-worker's persistent sessions are not measured: they keep one worker between
  messages, while every execution here starts clean.

## Caveats

- Except in the warm pool section: one machine, one run of `N=30` per scenario. Absolute numbers will differ elsewhere; the
  ratios are the useful part.
- The Node 26.8.1 binary used here came from the `node-linux-x64` npm package, because
  nodejs.org was not reachable from the benchmark environment, so its checksum was not
  verified against the official release.
- `secure-eval-worker` keeps its workers in the host process; `ai-code-runner-sm` uses child
  processes whose memory is not included in `hostRssDeltaMb`.
