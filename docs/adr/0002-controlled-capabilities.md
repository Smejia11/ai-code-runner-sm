# ADR 0002: Controlled capabilities for agents

- **Status:** accepted
- **Date:** 2026-12-15
- **Deciders:** Santiago Mejía (maintainer)

## Context

With ADR 0001, an agent can write code and iterate on it inside an OS sandbox with no
network and no host files. Real tasks often need some data from the outside world: a
document, a record, a web page. Giving the sandbox network or file access would break the
boundary. Exposing a live channel from the sandbox to the host (host functions) would let
untrusted code call into the host process.

## Decision

1. **Capabilities run in the orchestrator, never in the sandbox.** The caller declares them
   in the policy. The agent requests a call as data, in a fenced block
   (` ```capability {"name": "files.read", "args": {"path": "guide.md"}} ``` `). Generated
   code never gets a channel to the host.
2. **A reply is exactly one block**: code or one capability request, never both.
3. **Every call goes through the same steps**, in this order:
   1. the capability must be declared, otherwise `denied`;
   2. the per-capability quota (`maxCalls`) and the task quota (`maxCapabilityCalls`) must
      not be exhausted, otherwise `quota`;
   3. the arguments must match the capability's schema, otherwise `denied`;
   4. if `requiresApproval`, the caller's `approveCapability()` must return `true`,
      otherwise `rejected` (no hook means rejected);
   5. the handler runs with a timeout and an abort signal, otherwise `timeout`;
   6. the result must be JSON and fit in `maxResultBytes`, otherwise `error`.
   A failed call is reported to the agent and the task continues; quotas guarantee the
   loop ends.
4. **Results are untrusted data.** They go back to the model cleaned, capped and delimited
   like program output. Generated code receives successful results as
   `./capability-results.json` in its work directory, still with no network.
5. **Errors don't leak.** Only messages of `CapabilityError`, which the handler author
   writes for the agent on purpose, reach the model. Any other error becomes a generic
   "capability failed".
6. **Lethal trifecta rule.** Each capability declares traits: `privateData`,
   `untrustedContent`, `egress`. A policy whose capabilities together have all three is
   rejected unless it sets `allowLethalTrifecta: true`, and that flag is audited. Untrusted
   content can steer the model into sending private data out; the rule makes that
   combination an explicit decision.
7. **Own argument validator, no dependency.** A small subset of JSON Schema: a flat object
   with `additionalProperties: false`; strings with a required `maxLength`, optional
   `minLength`, `pattern` (full match) and `enum`; integers and numbers with `minimum` and
   `maximum`; booleans. Schemas are checked when the policy is resolved, and property names
   such as `__proto__`, `constructor` and `prototype` are rejected.
8. **Audit with hashes only.** Each call adds a `capability_call` event: call id, name,
   SHA-256 of the validated arguments and of the result, status, approval and duration.
   Arguments and results are not stored in clear, consistent with ADR 0001.
9. **First built-in capability: `readFiles({ root })`**, a `files.read` capability confined
   to a directory: real path inside `root`, final component not a symlink, regular files
   only, no hard-linked files, no hidden files by default, and a size cap. Default traits:
   `privateData: true`.
10. **`httpGet` comes in a separate change** with its own review: redirects, IP literals,
    DNS rebinding, proxies, decompression bombs and exfiltration through arguments each need
    a defense and a test. *Update:* implemented; its attacks and defenses are listed in
    THREAT-MODEL.md (H1–H10).

## Alternatives considered

- **Host functions inside the sandbox.** Rejected: a live channel from untrusted code to the
  host process is the boundary this project exists to avoid.
- **Network allowlist inside the sandbox.** Rejected for now: the code could exfiltrate to
  any allowed domain with any payload, outside the audit and the quotas.
- **Native tool calling of each model provider.** Rejected: couples the library to one
  format. The fenced-block protocol works with any model, and adapters can map it to
  native tool calling if they want.
- **`ajv` for schemas.** Rejected: first runtime dependency for a small, well-bounded need.

## Consequences

- Every action an agent takes on the world is declared by the caller, validated, limited
  and recorded.
- Handlers written by the caller run with the orchestrator's permissions; they are part of
  the trusted computing base and must validate and authorize what they do.
- Indirect prompt injection through capability results is reduced, not prevented. The
  trifecta rule limits its worst consequence.
- `readFiles` cannot detect a file swapped by another local process between its checks and
  the open; the agent has no way to write to the host, so this needs a separate local actor.
