# Benchmark: ai-code-runner-sm vs secure-eval-worker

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
# Node 26.5.1–26.8.x: secure-eval-worker 0.2.0 fails closed on later 26.x versions
# ("Unreviewed Node capability surface"), by design.
N=30 npm run bench > results.json
```

`nono` must be on `PATH`. The script checks that every runner returns the same result before
measuring, warms up 3 times, then measures `N` sequential executions per scenario.

## Scenarios

| Scenario | What runs |
|---|---|
| `trivial` | `return 42` / `console.log(42)` |
| `cpu` | sum of `Math.sqrt(i)` for 5 million values |
| `throughput` | 40 trivial executions, 4 at a time (secure-eval-worker's default admission limit) |
| `hostRssDeltaMb` | growth of the benchmark process RSS during the runner's scenarios (child processes are not counted) |

Runners: `secure-eval-worker`, `ai-code-runner-sm` with `nono` (default layers), and
`ai-code-runner-sm` with `local-unsafe` as a reference for the cost of spawning `node` alone.

## Results (2026-12-15)

Raw data: [results-2026-12-15.json](./results-2026-12-15.json). Linux 6.18, 2 vCPU, 8 GB,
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

## Conclusion

**For AI agents, the extra isolation costs little.** `ai-code-runner-sm` adds about 90 ms per
execution compared with `secure-eval-worker` (218 ms vs 125 ms p50) and runs about 16% fewer
executions per second (8.9/s vs 10.6/s). In an agent loop, each iteration waits for a model
call that usually takes seconds, so those 90 ms are a small fraction of every turn.

What that cost buys:

- **A boundary enforced by the operating system**, not only inside Node: a bug in Node or V8
  that escapes the JavaScript hardening still hits Landlock and namespaces (or a microVM with
  `e2b`). `secure-eval-worker`'s own documentation recommends adding such an outer boundary
  for hostile code.
- **A flat host process:** untrusted code runs in child processes that exit after each run,
  so the host did not grow, while `secure-eval-worker` added 70 MB to it in this benchmark.
- **No Node version pinning:** it runs on Node 22, 24 and 26, while `secure-eval-worker`
  0.2.0 refuses Node versions it has not reviewed.

**When the difference does matter:** workloads that run thousands of short evaluations per
second, such as rules or expressions evaluated on every request. There, a worker in the
same process is the better fit, ideally inside an OS sandbox or container.

About half of the remaining gap is `nono` reading the whole `node` executable on every start
(~100 ms). If that improves upstream, the difference shrinks accordingly.

## Caveats

- One machine, one run of `N=30` per scenario. Absolute numbers will differ elsewhere; the
  ratios are the useful part.
- The Node 26.8.1 binary used here came from the `node-linux-x64` npm package, because
  nodejs.org was not reachable from the benchmark environment, so its checksum was not
  verified against the official release.
- `secure-eval-worker` keeps its workers in the host process; `ai-code-runner-sm` uses child
  processes whose memory is not included in `hostRssDeltaMb`.
