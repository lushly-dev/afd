# Session log — Loam Phase 5 Milestone C, Step 16: Shell commands over MCP

- **Date:** 2026-11-29
- **Area:** Loam Phase 5 Milestone C, Step 16 (`#1544`, `endpoints/loam/docs/phases/5-copilot/spec.md` §10.1, P5-C1 to P5-C3, D98)
- **Branch / PR:** `lush/loam-p5-step-16-shell-mcp` ([#3372](https://github.com/lushly-dev/afd/pull/3372))

## Outcome

Implemented Step 16 ("Shell commands over MCP") across `@lushly-dev/loam-kernel`, `@lushly-dev/loam-identity`, `@lushly-dev/loam-host`, and hosted browser tests (`@lushly-dev/loam-web`):

- **Input-dependent trust-record routing & server Phase 4 tables:** centralized `isServerRoutedCall` / `isServerCommandCall` in `trust-records.ts` (type-only imports preserving first-paint hygiene), expanded `SERVER_COMMANDS` (21) and `ROUTED_WRITES` (19), extended `TrustRecordSnapshotV1` with the 6 Phase 4 fields (access-filtered, `KERNEL_ONLY_FIELDS` stripped, effective `'expired'` projected, 24h `sntf_*` pruning), added `trust-record-migrate` (`INSERT IF ABSENT`, preserving opt-outs + `at`, verifying `on: true` digests), chunked atomic one-time browser migration (`migrateLocalFor`), scoped atomic `trust-record-settle` serialized across tabs/stores (`settings.serialize` with per-store queue + Web Locks), and `hostedRoutingVersion: 2` with pre-Step-16 v1 replay parity (A5) and actor-aware `recordedCall(name, input, context)`.
- **Connected MCP autonomy & live standing re-verification:** wired `registries.mcp` and enabled `createEnforcement` on `interface === 'mcp'` for principal-gated servers (`sntf_*` confirmations, `mcp:<person>:<agentId>` bucket isolation, human-only `personLabel`, `writerOf(context)` recording `agent:<id>` on project mutations, `RunConfirmedHook` re-checking live membership + `loam_connected_agent` standing with pre-dispatch durable claim release, and `createRemovalHook` retiring pending `sntf_*` on member removal).
- **Hosted MCP surface & relay `messageBytes`:** expanded `HOSTED_MCP_COMMANDS` (and `DESKTOP_MCP_COMMANDS` prefix) to 24 commands and enforced `Math.min(limits.request_body_bytes, server.parts.limits.values().messageBytes)` in `host/src/relay/route.ts`.

## Review & Verification

- **Two-model independent trust review:** Gemini 4 Neon (`high`) + GPT-6.2 Astra (`high`), followed by focused verification passes (`approve`). All 11 blockers and 2 improvements resolved and covered by regression tests in `kernel/src/identity/step16-hosted-phase4.test.ts`, `identity/src/mcp-step16.test.ts`, `host/src/kernel-call.test.ts`, `host/src/mcp.test.ts`, and `host/src/relay/route.test.ts`.
- **Budgets (D115):** first paint within existing ceilings (`jsMinified` 359,272 / 359,500; `jsGzip` 107,655 / 107,800); raised `kernelMinified` (172,200 → 174,500), `lateMinified` (189,000 → 192,000), `lateSettingsMinified` (147,000 → 149,500), and `lateHostedMinified` (6,200 → 13,500).
