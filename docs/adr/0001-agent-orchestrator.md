# ADR 0001: AI agent orchestrator on top of `run()`

- **Status:** accepted
- **Date:** 2026-12-15
- **Deciders:** Santiago Mejía (maintainer)

## Context

`ai-code-runner-sm` runs untrusted JavaScript/TypeScript in a sandbox (`nono` or `e2b`)
with limits and a hash-chained log. The next step is a loop where an AI model writes code,
the code runs, the model reads the result and fixes the code, until it works or a limit is
reached. The model's replies, the code it writes and the output of that code are all
untrusted, and the model must not be able to widen its own permissions.

## Decision

1. **The model has no tools.** A `CodeAgent` is `{ provider, model, generate(turn, signal) }`
   and returns text. The orchestrator extracts exactly one fenced code block and passes it
   to the existing `run()`. Security comes from what the model cannot reach, not from
   detecting malicious prompts.
2. **`run()` is the only way code executes.** `src/agent/` cannot import `child_process`,
   `vm`, `worker_threads` or `cluster`, nor use `eval` or `new Function` (ESLint rule plus a
   test over the built files). `local-unsafe` is rejected by the agent policy.
3. **The policy is fixed by the caller and frozen.** `resolvePolicy()` validates every
   number against a ceiling, rejects environment variables such as `PATH`, `HOME`,
   `NODE_*`, `LD_*` and `DYLD_*`, copies and freezes everything. Model replies are never read
   as configuration.
4. **Success is decided by the caller's acceptance tests** when given. The generated code is
   saved as `solution.mjs` (or `.ts`) next to the tests via a new optional `files` option of
   `run()`. Without acceptance tests, success means exit code 0, and the docs say so.
5. **Output goes back to the model as data:** cleaned of ANSI, control, bidi and zero-width
   characters, capped, with `policy.env` values redacted, and wrapped between markers
   carrying a random nonce that the content cannot contain.
6. **Separate audit chain** (`agent-audit.jsonl`) built on `appendLog()`. It stores hashes of
   the code and the instruction, never their text (maintainer's decision), and links each
   execution to the previous one (`parentExecutionId`) and to the runner's `logId`.
   `getTaskHistory()` verifies the chain before returning anything.
7. **No model SDKs in the package.** Only `ScriptedAgent` (deterministic, for tests) is
   shipped. Anthropic and OpenAI-compatible adapters live in `examples/`, built on `fetch`.
8. **Separate entry point** `ai-code-runner-sm/agent`. The existing public API does not change
   (`files` is an additive option).

## Alternatives considered

- **Give the model a "run code" tool** (function calling). Rejected: it moves the decision of
  what and how to execute to the model and couples the library to one tool-calling format.
- **Filter "malicious" prompts or output.** Rejected as a security boundary: not verifiable.
  Cleaning and delimiting are kept only to reduce injection, and documented as such.
- **Store each version of the code.** Rejected for now: the hash identifies the version that
  produced each result, `finalCode` is returned to the caller, and the log stays free of
  code that could contain sensitive data.
- **Bundle provider SDKs.** Rejected: new runtime dependencies and supply-chain surface for
  something that is a single HTTP call.

## Consequences

- The model's worst case, even under successful prompt injection, is writing different code,
  which runs under the same sandbox and the same frozen policy.
- Callers who want a human in the loop pass `approve(code, info)`; it is optional and
  defaults to none.
- Prompt injection is reduced, not prevented; the threat model lists it as residual risk.
- One process should write a given log directory at a time.
