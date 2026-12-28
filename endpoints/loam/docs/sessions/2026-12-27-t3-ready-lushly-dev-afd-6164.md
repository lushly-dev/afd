# Replay stays consistent when scope, access, experiments, or apps change mid-call

- Date: 2026-12-27
- Area: phase 2–4, journal ordering and replay
- Branch: `t3/ready-lushly-dev-afd-6164` for [#6164](https://github.com/lushly-dev/afd/issues/6164)

Fixed replay divergences when access, experiment gates, or workspace-app enablement change while
another call runs, and documented the remaining kernel-internal settle overlaps in
`endpoints/loam/docs/phases/2-scope-projects/spec.md` §10. The overlaps left to `#5933`, a person's own app
call among them, are closed by [its change](2026-12-25-lush-loam-archive-replay.md), which also took over
the calls whose entry can say what let them in. Live behaviour and the journal format
are unchanged, and no refused call is ever let through.

- Added `StoreOrderV1.checked()` in `journal-order.ts` and `LateScope.onHandler` right before
  `order.handler` (plus pre-`documents.serial` `record:workspace-app` registration for hosted
  non-recorded app calls, and `app-open` / `scope-set { app }` / `layout-set` checks) while
  skipping mounted `recorded: true` apps and restricting `RECORDED_AUTONOMY` restoration on
  replay to top-level `agent`/`mcp` calls without `caller` or `confirmation`.
- Added replay-only `holdExperimentGate` (`testing-running.ts`) and `holdForReplay`
  (`settings/experiments.ts`) so `experiment-disable` returns and emits immediately live while
  overlapping human, agent, and queued document writes replay with zero difference and tampered
  entries diverge.
- Registered `read(true)` on access, membership, agent-member, workspace-app, and
  experiment-gate refusal sites (`late/scope-change.ts`, `scope/middleware.ts`,
  `scope/scope-commands.ts`, `scope/project-writes.ts`, `apps/app-commands.ts`,
  `documents/document-types.ts`, `identity/agent-members.ts`, `settings/experiments.ts`,
  `late/shell-commands.ts`) plus `record:membership` `wrote()` in `session-settle.ts` and
  `membership-settle`, while keeping `agent-member-list` and `agent-member-get` free of WAR
  reads so stalled provider reads never block live agent withdrawal.
- Added `onPublish` to `putWorkspaceApp` (`scope/stores.ts`) and `record:workspace-app` ordering
  to `workspace-app-set`, `workspace-app-list`, `app-open`, and `scope-set { app }`.
- Added replay-only `shouldCheckDocumentRefusal` (`testing-running.ts`) and
  `REPLAY_CHECK_DOCUMENT_REFUSAL` (`late/scope-change.ts`, before `lineFour` and Line 2) so a
  queued human or `agt_*` document write refused `DOCUMENT_NOT_FOUND` when `project-update`
  closes its project replays cleanly without ever invoking the handler.
- Added unit tests in `journal-order.test.ts` and regression, liveness, and tamper tests in
  `apps/replay-scope-overlap.test.ts`.
