# MCP resource subscriptions and change notifications: status

Epic: [#3396](https://github.com/lushly-dev/afd/issues/3396) (local mounts [#4861](https://github.com/lushly-dev/afd/issues/4861), hosted relay [#5068](https://github.com/lushly-dev/afd/issues/5068)). File new work for this area as a sub-issue under `#3396` (or the language parity follow-ups in Step 3).

Read this before the [proposal](mcp-resource-subscriptions.proposal.md). It records what is done and what remains so an agent never has to scan the codebase to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open", with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them; link the issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** active (approved 2026-12-12, decisions S1 to S5 accepted as recommended by the owner; proposal merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) as `cd7c7ef`; Step 0 merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) as `ac72a45`; Step 1 merged in [#5055](https://github.com/lushly-dev/afd/pull/5055) as `ced9c3f`; Step 2a merged in [#5070](https://github.com/lushly-dev/afd/pull/5070) as `10751d00a`; Step 2b merged in [#5175](https://github.com/lushly-dev/afd/pull/5175)).
- **Last verified:** 2026-12-14 against `main` at `d60e2523` plus Step 3 C++ (`#5053`, PR [#5177](https://github.com/lushly-dev/afd/pull/5177)) full `pnpm verify`. The [session log](#session-log) records Step 2a, Step 2b, and Step 3 C++ tests.
- **Done:**
  - Proposal reviewed (4 passes, 31 findings resolved), decisions S1 to S5 accepted by the owner, and merged in [#5030](https://github.com/lushly-dev/afd/pull/5030) (`cd7c7ef`).
  - Step 0 (`spec/`) reviewed (3 passes), merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) (`ac72a45`, 49/49 CI checks green, verified by content).
  - Step 1 (TypeScript `packages/core` and `packages/server`) reviewed (2 passes), merged in [#5055](https://github.com/lushly-dev/afd/pull/5055) (`ced9c3f`, 111/111 CI checks green, verified by content 2026-12-12).
  - Step 2a (Loam local HTTP and desktop HTTP/stdio) merged in [#5070](https://github.com/lushly-dev/afd/pull/5070) (`10751d00a`), completing [#4861](https://github.com/lushly-dev/afd/issues/4861).
  - Step 3 parity follow-up issues filed and triaged: Python [#5051](https://github.com/lushly-dev/afd/issues/5051), Rust [#5052](https://github.com/lushly-dev/afd/issues/5052), C++ [#5053](https://github.com/lushly-dev/afd/issues/5053).
  - Step 2b tracking issue filed and triaged under `#3396`: Loam hosted relay [#5068](https://github.com/lushly-dev/afd/issues/5068).
- **Not done:** Step 3 remaining languages (Python `#5051`, Rust `#5052`; C++ `#5053` merged in [#5177](https://github.com/lushly-dev/afd/pull/5177)).

## Implementation plan

| Step | State | Evidence | Next gate |
| --- | --- | --- | --- |
| 0. `spec/` | Done | Merged in [#5037](https://github.com/lushly-dev/afd/pull/5037) (`ac72a45`, 49/49 CI checks green, verified by content 2026-12-12): [`spec/resource-subscriptions.md`](../../../../spec/resource-subscriptions.md) (RS1–RS6), [`spec/vectors/resource-subscriptions.json`](../../../../spec/vectors/resource-subscriptions.json), amendments to `spec/mcp-resources.md`, `spec/context-fields.md`, `spec/authorization.md`, `spec/tool-strategies.md`, `spec/registry.json`, `spec/capabilities/*`, `scripts/check-vector-drift.mjs`, and `afd-spec` changeset. | Complete |
| 1. TypeScript (`packages/server`) | Done | Merged in [#5055](https://github.com/lushly-dev/afd/pull/5055) (`ced9c3f`, 111/111 CI checks green, verified by content 2026-12-12): `resource-subscriptions: "1.0"` in `packages/core` and `packages/server`, 132 tests (`resource-subscriptions-vectors.test.ts` and `resource-subscriptions.test.ts`), `spec/capabilities/typescript.json` synced. | Complete |
| 2a. Loam local HTTP + desktop (`endpoints/loam`) | Done | Merged in [#5070](https://github.com/lushly-dev/afd/pull/5070). `loam-kernel` (`mounted-subscriptions.ts`, `shell-open.ts`, `mounted.ts`, `plain-mcp.ts`), `loam-chrome` (`view-host.ts`), `loam-web` (`mount.ts`, `mount-desktop.ts`, `ports.ts`), `loam-desktop` (`mounts.rs`, `mounts_subscriptions.rs`, `mounts_owner.rs`, `mounts_proof.rs`, zero new IPC commands), unit tests (`mounted-subscriptions.test.ts`, `mounted-view-calls.test.ts`, `mount.test.ts`, `mount-desktop.test.ts`, Rust `subscription_tests`), Chromium E2E (`mounted-view.test.ts`), phase 5 §9.3 & T32 amendment. Closed [#4861](https://github.com/lushly-dev/afd/issues/4861). | Complete |
| 2b. Loam hosted relay (`endpoints/loam/packages/host`) | Done | Merged in [#5175](https://github.com/lushly-dev/afd/pull/5175). `loam-host` (`relay/subscriptions.ts`, `relay/message.ts`, `relay/decide.ts`, `relay/rebuild.ts`, `relay/route.ts`, `kernel-call.ts`, `mcp.ts`, `host.ts`), `loam-kernel` (`mounted-subscriptions.ts`), `loam-web` (`mount.ts`), 21 host unit/lifecycle test files + `mount.test.ts` + `mounted-subscriptions.test.ts`, hosted Chromium E2E (`test/hosted/relay-subscriptions.test.ts`), phase 5 §9.3 & phase 6 §8.1 amendments. Closed [#5068](https://github.com/lushly-dev/afd/issues/5068). | Complete |
| 3. Language parity (Python, Rust, C++) | In progress (C++ `#5053` merged in [#5177](https://github.com/lushly-dev/afd/pull/5177); Python `#5051` merged in [#5186](https://github.com/lushly-dev/afd/pull/5186)) | Python [#5051](https://github.com/lushly-dev/afd/issues/5051) merged in [#5186](https://github.com/lushly-dev/afd/pull/5186) (`resource_subscriptions_types.py`, `resource_subscriptions.py`, `resource_subscriptions_handlers.py`, 128 tests in `test_resource_subscriptions_vectors.py`, `test_resource_subscriptions.py`, and `test_resource_subscriptions_regressions.py`, `spec/capabilities/python.json` synced); C++ [#5053](https://github.com/lushly-dev/afd/issues/5053) merged in [#5177](https://github.com/lushly-dev/afd/pull/5177) (`afd::mcp_stdio` stdio `resource-subscriptions` `1.0`, `resource_subscriptions_vectors_test.cpp`, `spec/capabilities/cpp.json` synced); Rust [#5052](https://github.com/lushly-dev/afd/issues/5052) remains open. | Independent implementation for Rust `#5052` |

## Open questions

None. All five design decisions (S1 to S5) were accepted as recommended by the owner on 2026-12-12 and are recorded in the [proposal](mcp-resource-subscriptions.proposal.md#decisions-approved-2026-12-12).

## Follow-ups not yet issues

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-12-12 | Proposal session | File standalone Step 3 parity issues for Python, Rust, and C++ (`resource-subscriptions` `1.0` profile and `spec/vectors/resource-subscriptions.json`) once Step 0 merges. | Done ([#5051](https://github.com/lushly-dev/afd/issues/5051), [#5052](https://github.com/lushly-dev/afd/issues/5052), [#5053](https://github.com/lushly-dev/afd/issues/5053)) |
| 2026-12-12 | Proposal session | File standalone Step 2b tracking issue for Loam hosted relay `subscriptions/listen` streaming if not covered under `#3396` after Step 2a closes `#4861`. | Done ([#5068](https://github.com/lushly-dev/afd/issues/5068)) |

## Session log

| Date | Session | What changed |
| --- | --- | --- |
| 2026-12-12 | Proposal session ([#5030](https://github.com/lushly-dev/afd/pull/5030)) | Drafted and reviewed the proposal (4 passes, 31 findings resolved), recorded owner acceptance of decisions S1 to S5, and landed `docs/features/proposed/mcp-resource-subscriptions/` in `cd7c7ef`. |
| 2026-12-12 | Step 0 session ([#5037](https://github.com/lushly-dev/afd/pull/5037)) | Reopened and claimed `#4861`, promoted the proposal to `docs/features/active/mcp-resource-subscriptions/`, created this `STATUS.md`, authored `spec/resource-subscriptions.md` (RS1–RS6) and `spec/vectors/resource-subscriptions.json`, amended `spec/mcp-resources.md`, `spec/context-fields.md`, `spec/authorization.md`, `spec/tool-strategies.md`, `spec/registry.json`, `spec/capabilities/*`, and `scripts/check-vector-drift.mjs`, and landed in `ac72a45`. |
| 2026-12-12 | Step 1 session ([#5055](https://github.com/lushly-dev/afd/pull/5055)) | Filed Step 3 parity issues (`#5051` Python, `#5052` Rust, `#5053` C++). Implemented `resource-subscriptions` `1.0` in `packages/core` and `packages/server` with 132 tests (`resource-subscriptions-vectors.test.ts` and `resource-subscriptions.test.ts`), reviewed in 2 passes, and landed in `ced9c3f`. |
| 2026-12-13 | Step 2a session ([#5070](https://github.com/lushly-dev/afd/pull/5070)) | Filed Step 2b hosted relay issue (`#5068`) under `#3396`. Wired Loam local HTTP and desktop HTTP/stdio `mount-notified` resource subscriptions across `loam-kernel`, `loam-chrome`, `loam-web`, and `loam-desktop` (zero new Tauri IPC commands, zero bundle ceiling raises), amended phase 5 §9.3 and T32, and landed in `10751d00a` closing `#4861`. |
| 2026-12-13 | Step 2b session ([#5175](https://github.com/lushly-dev/afd/pull/5175)) | Implemented hosted relay `subscriptions/listen` streaming for `views = true` mounts across `loam-host`, `loam-kernel`, and `loam-web`: method allow-list (refusing `views = false` and legacy `resources/subscribe`), verified session + server-decided `dev.loam/scope` binding, optional relay `canSubscribe`, strict SSE allow-list + 64 KiB per-event framing, dedicated per-session (8) and per-person (16) stream caps, immediate teardown on sign-out / project revocation / member removal / `expiresAt`, unit + hosted Chromium E2E tests, and phase 5 §9.3 / phase 6 §8.1 amendments. Closes `#5068`. |
| 2026-12-14 | Step 3 C++ session ([#5177](https://github.com/lushly-dev/afd/pull/5177), `#5053`) | Implemented opt-in `resource-subscriptions` `1.0` over stdio in `afd::mcp_stdio` (`ResourceSubscriptionConfig`, `ResourceSubscriptionCaller`, `ResourceUpdateAudienceDescriptor`, `notify_resource_updated`, `close_subscriptions`, `active_subscription_count`, modern `2026-07-28` `subscriptions/listen` + `notifications/cancelled`, legacy `2025-11-25` stateful stdio `resources/subscribe`/`unsubscribe`, declared context fields with `context_hook` precedence, fail-closed `can_subscribe`, and `max_pending_events` slow-reader overflow), added `packages/cpp/tests/resource_subscriptions_vectors_test.cpp` loading `spec/vectors/resource-subscriptions.json` (stdio + shared cases), synced `spec/capabilities/cpp.json` / `docs/language-parity.md` / `spec/resource-subscriptions.md`, updated `afd-cpp` skill, and added `.changeset/cpp-resource-subscriptions.md`. |
| 2026-12-14 | Step 3 Python session ([#5186](https://github.com/lushly-dev/afd/pull/5186)) | Implemented opt-in `resource-subscriptions` `1.0` in `python/src/afd/` (modern HTTP/stdio `subscriptions/listen`, legacy stateful stdio `resources/subscribe`/`unsubscribe`, opt-out `-32602` parity replacing SDK `ListenHandler` echo, Decision S1/S2, `authorize` hook, `notify_resource_updated`, `revoke_resource_subscriptions`, bounded queues, 128 vector, live, and regression tests), synced `spec/capabilities/python.json`, updated `afd-python` skill, and added `.changeset/resource-subscriptions-python.md`. Closes `#5051`. |
