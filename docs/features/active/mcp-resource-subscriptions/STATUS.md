# MCP resource subscriptions and change notifications: status

Epic: [#3396](https://github.com/lushly-dev/afd/issues/3396) (tracking issue [#4861](https://github.com/lushly-dev/afd/issues/4861)). File new work for this area as a sub-issue under `#3396` (or the language parity follow-ups in Step 3).

Read this before the [proposal](mcp-resource-subscriptions.proposal.md). It records what is done and what remains so an agent never has to scan the codebase to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open", with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them; link the issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** active (approved 2026-12-12, decisions S1 to S5 accepted as recommended by the owner; proposal merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) as `cd7c7ef`). Step 0 (`spec/`) is in progress on `t3/mcp-resource-subscriptions-step-0`.
- **Last verified:** 2026-12-12 on `t3/mcp-resource-subscriptions-step-0` branched from `origin/main` (`b9ffda0`).
- **Done:** Proposal reviewed (4 passes, 31 findings resolved), decisions S1 to S5 accepted by the owner, and merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) (`cd7c7ef`).
- **Not done:** Step 0 (`spec/`, in progress), Step 1 (TypeScript `packages/server`), Step 2a (Loam local HTTP + desktop stdio/HTTP `mount-notified`, closes `#4861`), Step 2b (Loam hosted relay `subscriptions/listen`), and Step 3 (Python, Rust and C++ parity follow-ups).

## Implementation plan

| Step | State | Evidence | Next gate |
| --- | --- | --- | --- |
| 0. `spec/` | In progress | New [`spec/resource-subscriptions.md`](../../../../spec/resource-subscriptions.md) (RS1–RS6) and specification-authored [`spec/vectors/resource-subscriptions.json`](../../../../spec/vectors/resource-subscriptions.json); amendments to `spec/mcp-resources.md` (R1, R5), `spec/context-fields.md`, `spec/authorization.md` (M6), `spec/tool-strategies.md`, `spec/registry.json` (`resource-subscriptions` `1.0` profile, leaving core `1.0` and `resources-and-skills` `1.1`), `spec/capabilities/*`, `scripts/check-vector-drift.mjs`, and `afd-spec` changeset; proposal promoted to `active/`. | Review, local gates (`check:capabilities`, `check:spec-registry`, `check-vector-drift`, `alfred`, language vector suites), PR and merge queue |
| 1. TypeScript (`packages/server`) | Open | Blocked on Step 0 landing. Opt-in subscriptions on `createMcpServer`, `createMcpHandler`, and `serveModernStdio`; AFD-owned `subscriptions/listen` + legacy stdio `resources/subscribe`/`unsubscribe`; `notifyResourceUpdated` + `revokeResourceSubscriptions`; advertise `resource-subscriptions: "1.0"`; load `spec/vectors/resource-subscriptions.json`. | Step 0 merged |
| 2a. Loam local HTTP + desktop (`endpoints/loam`) | Open | Blocked on Step 1. Slot broker `resources/subscribe`/`unsubscribe` (rate-limited, `dev.loam/scope`-bound), local HTTP and desktop stdio/HTTP acknowledgment-based lifecycle, reconnect + re-read, coalesced `'mount-notified'`, phase 5 §9.3 & T32 amendment. Closes `#4861`. | Step 1 merged |
| 2b. Loam hosted relay (`endpoints/loam/packages/host`) | Open | Blocked on Step 2a (Decision S4). Allowlist `subscriptions/listen` on `views = true` mounts with per-person/per-scope URI authorization, per-session stream caps, and token-expiry teardown. | Step 2a merged |
| 3. Language parity (Python, Rust, C++) | Open | Standalone follow-up issues per language once Step 0 lands: Python (`mcp` 2.3 `subscriptions/listen`, fixing default `_honored_subset` opt-out parity), Rust (`rmcp` `3.9+` / `3.12.0` `accepted_subscription_filter`/`listen` + legacy `subscribe`), C++ (`afd::mcp_stdio` modern `subscriptions/listen` + legacy `resources/subscribe`). | Step 0 merged; file per-language issues |

## Open questions

None. All five design decisions (S1 to S5) were accepted as recommended by the owner on 2026-12-12 and are recorded in the [proposal](mcp-resource-subscriptions.proposal.md#decisions-approved-2026-12-12).

## Follow-ups not yet issues

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-12-12 | Proposal session | File standalone Step 3 parity issues for Python, Rust, and C++ (`resource-subscriptions` `1.0` profile and `spec/vectors/resource-subscriptions.json`) once Step 0 merges. | Open |
| 2026-12-12 | Proposal session | File standalone Step 2b tracking issue for Loam hosted relay `subscriptions/listen` streaming if not covered under `#3396` after Step 2a closes `#4861`. | Open |

## Session log

| Date | Session | What changed |
| --- | --- | --- |
| 2026-12-12 | Proposal session ([#5030](https://github.com/lushly-dev/afd/pull/5030)) | Drafted and reviewed the proposal (4 passes, 31 findings resolved), recorded owner acceptance of decisions S1 to S5, and landed `docs/features/proposed/mcp-resource-subscriptions/` in `cd7c7ef`. |
| 2026-12-12 | Step 0 session (`t3/mcp-resource-subscriptions-step-0`) | Reopened and claimed `#4861`, promoted the proposal to `docs/features/active/mcp-resource-subscriptions/`, created this `STATUS.md`, authored `spec/resource-subscriptions.md` (RS1–RS6) and `spec/vectors/resource-subscriptions.json`, amended `spec/mcp-resources.md`, `spec/context-fields.md`, `spec/authorization.md`, `spec/tool-strategies.md`, `spec/registry.json`, `spec/capabilities/*`, and `scripts/check-vector-drift.mjs`, and synced generated tables. |
