# MCP resource subscriptions and change notifications: status

Epic: [#3396](https://github.com/lushly-dev/afd/issues/3396) (tracking issue [#4861](https://github.com/lushly-dev/afd/issues/4861)). File new work for this area as a sub-issue under `#3396` (or the language parity follow-ups in Step 3).

Read this before the [proposal](mcp-resource-subscriptions.proposal.md). It records what is done and what remains so an agent never has to scan the codebase to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open", with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them; link the issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** active (approved 2026-12-12, decisions S1 to S5 accepted as recommended by the owner; proposal merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) as `cd7c7ef`; Step 0 merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) as `ac72a45`). Step 1 (TypeScript `packages/server`) is in progress on `t3/mcp-resource-subscriptions-ts`.
- **Last verified:** 2026-12-12 on `t3/mcp-resource-subscriptions-ts` branched from `origin/main` (`ac72a45`).
- **Done:**
  - Proposal reviewed (4 passes, 31 findings resolved), decisions S1 to S5 accepted by the owner, and merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) (`cd7c7ef`).
  - Step 0 (`spec/`) reviewed (3 passes), merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) (`ac72a45`, 49/49 CI checks green, verified by content).
  - Step 3 parity follow-up issues filed and triaged: Python [#5051](https://github.com/lushly-dev/afd/issues/5051), Rust [#5052](https://github.com/lushly-dev/afd/issues/5052), C++ [#5053](https://github.com/lushly-dev/afd/issues/5053).
- **Not done:** Step 1 (TypeScript `packages/server`, in progress), Step 2a (Loam local HTTP + desktop stdio/HTTP `mount-notified`, closes `#4861`), Step 2b (Loam hosted relay `subscriptions/listen`), and Step 3 (Python `#5051`, Rust `#5052`, C++ `#5053`).

## Implementation plan

| Step | State | Evidence | Next gate |
| --- | --- | --- | --- |
| 0. `spec/` | Done | Merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) (`ac72a45`, 49/49 CI checks green, verified by content 2026-12-12): [`spec/resource-subscriptions.md`](../../../../spec/resource-subscriptions.md) (RS1–RS6), [`spec/vectors/resource-subscriptions.json`](../../../../spec/vectors/resource-subscriptions.json), amendments to `spec/mcp-resources.md`, `spec/context-fields.md`, `spec/authorization.md`, `spec/tool-strategies.md`, `spec/registry.json`, `spec/capabilities/*`, `scripts/check-vector-drift.mjs`, and `afd-spec` changeset. | Complete |
| 1. TypeScript (`packages/server`) | In progress | `packages/core/src/contract.ts` (`resource-subscriptions: "1.0"`), `packages/server/src/resource-subscriptions-types.ts`, `resource-subscriptions.ts`, `resource-subscriptions-transport.ts`, wired into `resources.ts`, `server-types.ts`, `mcp-modern.ts`, `mcp-auth.ts`, `server.ts`, `index.ts`; `resource-subscriptions-vectors.test.ts` (110 vector cases) and `resource-subscriptions.test.ts` (22 live transport/security/hardening tests); `spec/capabilities/typescript.json` synced. | Independent review, local gates, PR and merge queue |
| 2a. Loam local HTTP + desktop (`endpoints/loam`) | Open | Blocked on Step 1. Slot broker `resources/subscribe`/`unsubscribe` (rate-limited, `dev.loam/scope`-bound), local HTTP and desktop stdio/HTTP acknowledgment-based lifecycle, reconnect + re-read, coalesced `'mount-notified'`, phase 5 §9.3 & T32 amendment. Closes `#4861`. | Step 1 merged |
| 2b. Loam hosted relay (`endpoints/loam/packages/host`) | Open | Blocked on Step 2a (Decision S4). Allowlist `subscriptions/listen` on `views = true` mounts with per-person/per-scope URI authorization, per-session stream caps, and token-expiry teardown. | Step 2a merged |
| 3. Language parity (Python, Rust, C++) | Open | Standalone follow-up issues filed 2026-12-12: Python [#5051](https://github.com/lushly-dev/afd/issues/5051), Rust [#5052](https://github.com/lushly-dev/afd/issues/5052), C++ [#5053](https://github.com/lushly-dev/afd/issues/5053). | Independent implementation per language |

## Open questions

None. All five design decisions (S1 to S5) were accepted as recommended by the owner on 2026-12-12 and are recorded in the [proposal](mcp-resource-subscriptions.proposal.md#decisions-approved-2026-12-12).

## Follow-ups not yet issues

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-12-12 | Proposal session | File standalone Step 3 parity issues for Python, Rust, and C++ (`resource-subscriptions` `1.0` profile and `spec/vectors/resource-subscriptions.json`) once Step 0 merges. | Done ([#5051](https://github.com/lushly-dev/afd/issues/5051), [#5052](https://github.com/lushly-dev/afd/issues/5052), [#5053](https://github.com/lushly-dev/afd/issues/5053)) |
| 2026-12-12 | Proposal session | File standalone Step 2b tracking issue for Loam hosted relay `subscriptions/listen` streaming if not covered under `#3396` after Step 2a closes `#4861`. | Open |

## Session log

| Date | Session | What changed |
| --- | --- | --- |
| 2026-12-12 | Proposal session ([#5030](https://github.com/lushly-dev/afd/pull/5030)) | Drafted and reviewed the proposal (4 passes, 31 findings resolved), recorded owner acceptance of decisions S1 to S5, and landed `docs/features/proposed/mcp-resource-subscriptions/` in `cd7c7ef`. |
| 2026-12-12 | Step 0 session ([#5037](https://github.com/lushly-dev/afd/pull/5037)) | Reopened and claimed `#4861`, promoted the proposal to `docs/features/active/mcp-resource-subscriptions/`, created this `STATUS.md`, authored `spec/resource-subscriptions.md` (RS1–RS6) and `spec/vectors/resource-subscriptions.json`, amended `spec/mcp-resources.md`, `spec/context-fields.md`, `spec/authorization.md`, `spec/tool-strategies.md`, `spec/registry.json`, `spec/capabilities/*`, and `scripts/check-vector-drift.mjs`, and landed in `ac72a45`. |
| 2026-12-12 | Step 1 session (`t3/mcp-resource-subscriptions-ts`) | Filed Step 3 parity issues (`#5051` Python, `#5052` Rust, `#5053` C++). Implemented `resource-subscriptions` `1.0` in `packages/core` and `packages/server` (opt-in `resourceSubscriptions` / `resources.subscriptions`, AFD-owned HTTP SSE `subscriptions/listen`, dual-era stdio `subscriptions/listen` and `resources/subscribe`/`unsubscribe`, `notifyResourceUpdated`, `revokeResourceSubscriptions`, per-caller `audience`, custom multi-process `bus`, batched bounded `authorize` re-check, `expiresAt` lifetime caps, and `maxPendingEvents` backpressure) with 132 tests (`resource-subscriptions-vectors.test.ts` and `resource-subscriptions.test.ts`). |
