# Roadmap

`ai-code-runner-sm` aims to be a **secure execution engine for AI agents**, built on three
pillars. It does not try to harden Node.js from the inside: the boundary is the operating
system (or a microVM), and everything an agent does on the world is explicit, authorized
and auditable.

Security fixes and regressions always come before new features. Every item ships with its
threat-model update and attack tests, and nothing is described as available until it is
implemented and tested.

## Pillar 1: OS-level isolation

**Available:** `nono` provider (Landlock and Linux namespaces: no network, private `/tmp`, no
host files or environment), `e2b` provider (Firecracker microVM without internet access),
time, V8 heap and output limits, process-group kill, `node --permission` as an extra layer.

Next:

- [ ] **Admission control:** a process-wide cap on concurrent sandboxes, rejecting
      immediately with a stable error instead of queueing without bound.
- [ ] **macOS in CI:** `nono` supports Seatbelt, but only Linux is tested today.
- [ ] **Unix sockets at the OS layer:** ask `nono` to mediate `AF_UNIX` `connect()` (it mentions
      upcoming support), and use Landlock ABI 9 when kernels ship it. Today, on Node 22/24, the
      block depends on `--permission` plus the boot file.
- [ ] **Startup cost:** report upstream that `nono` 0.83 reads the whole executable before
      running it (~100 ms of the ~218 ms per run for `node`; see `bench/README.md`).
- [ ] **Narrow nono's system reads:** with `nono` alone, `/etc` and `/proc` are readable
      (default `system_read_linux_core` group). Deny what Node does not need, if nono's
      profiles allow it, so the OS layer does not depend on `node --permission` for these.
- [ ] **Hard memory and process limits** for the local provider, if `nono` or the platform
      can enforce them (today only the V8 heap is capped; see THREAT-MODEL).

## Pillar 2: Controlled capabilities

**Goal:** agents can use operations the caller grants (for example an HTTP GET to an
allowlisted domain, reading files from one directory, or a business function), and nothing
else. Capabilities run in the orchestrator, **outside the sandbox**; generated code never
gets a live channel to the host.

- [x] **ADR 0002:** design, threats and interfaces, approved before any code.
- [x] Capabilities declared in the policy, with an argument schema, per-capability limits
      and quotas.
- [x] Agents request capability calls as structured data, never as code.
- [x] Every call validated, optionally approved by a human, executed by the orchestrator
      and audited (capability, hash of arguments, hash of result, status).
- [x] Results passed to generated code as input files in its work directory, not through
      the network.
- [x] Lethal trifecta rule: private data + untrusted content + egress rejected unless
      explicitly allowed.
- [x] `readFiles`: read-only capability confined to a directory.
- [x] Attack tests: undeclared capabilities, out-of-allowlist arguments, quota exhaustion,
      injection through capability results.
- [x] **`httpGet`** in its own change: HTTPS only, exact host allowlist, no redirects, no IP
      literals, resolved-IP check against private ranges and pinned connection (DNS
      rebinding), proxy ignored, decompressed-size cap, total timeout.

## Pillar 3: Verifiable audit

**Available:** SHA-256 hash chains for every run (`runs.jsonl`) and every agent turn
(`agent-audit.jsonl`); `verifyLog()` detects edits, deletions and reordering, and with an
external anchor (`expectedHead`) also truncation and rewrites. The log stores hashes of code
and instructions, not their text.

Next:

- [ ] **`ai-runner audit verify`:** a CLI that checks a log and prints a per-task report (what
      the agent ran, code hashes, capabilities used, results).
- [ ] **External anchoring:** export or sign the head of the chain so a third party can verify
      the history without trusting the host that wrote it.
- [x] Capability calls included in the audit chain (with pillar 2).

## Road to 1.0

`1.0.0` will mean: the public API is stable (breaking it requires `2.0.0`) and the project is
fit for production use within its documented threat model. It ships when **all** of these
are true, not on a date:

- [ ] **Stable API:** no breaking change for at least two months, and the README marks which
      exports are stable and which are experimental.
- [ ] **External security review:** at least one person outside the project has tried to
      break the sandbox, the agent loop and the capabilities, and every finding is fixed or
      documented.
- [ ] **Real usage:** feedback from at least one user outside the project.
- [ ] **Admission control** and **macOS in CI** (pillar 1).
- [ ] **`ai-runner audit verify`** and external anchoring (pillar 3).
- [ ] **OpenSSF Best Practices badge** (passing).
- [ ] **Dependency risk accepted:** `nono` pinned and its version policy documented (it is
      still 0.x), with the fallback (`e2b`) tested.

Until then, minor versions (`0.x`) may still include breaking changes, always listed in the
CHANGELOG.

## Not planned

- An in-process sandbox based on `worker_threads`, `vm` or JavaScript hardening as the
  security boundary. See [docs/comparison.md](./docs/comparison.md) for projects that focus on that.
- Bundling model SDKs. Adapters stay as examples built on `fetch`.
