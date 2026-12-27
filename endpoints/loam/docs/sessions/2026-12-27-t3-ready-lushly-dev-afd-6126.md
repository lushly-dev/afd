# Replay a change of person during a confirmed call

- Date: 2026-12-27
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: on `t3/ready-lushly-dev-afd-6126`, for [#6126](https://github.com/lushly-dev/afd/issues/6126)

`replayKernel` diverged when another person signed in (or out) while a confirmed call was still
running: at the confirmed command itself (`data: removed`) for a native app, and at `prompt-settle`
for a connected app. Live, `notification-act` claims the confirmation before running the call, so
the change of person's `confirmations.withdraw` skips the claimed row. Because the journal did not
record that the claim preceded the change of person, replay withdrew the row first.

- **Journal order via `skippedClaims`:** `confirmations.withdraw` (`withdrawPending` in
  `confirmation-parts.ts`) now records any claimed pending inbox rows (and any in-flight slot
  confirmations on a person change) skipped during withdrawal onto the existing kernel-only
  `skippedClaims` context field (`dev.loam/skipped-claims`), which `confirmations.gate` strips from
  caller input on live calls. Live behavior, public exports, and bundle ceilings are unchanged, and
  journals written before this change carry no `skippedClaims` on person-change entries and replay as
  before.
- **Replay parity across native, connected, and provider modes:** during replay, `withdrawPending`
  leaves `skippedClaims` rows intact and marks them as claimed before the person change so
  `confirmedRun` and `inSlot` do not refuse them with `SESSION_CHANGED`. `session-settle.ts`
  snapshots `decidedNow()` in `authStart(call)` only live or when the replayed entry carries
  `skippedClaims`, preserving prior replay behavior for legacy signed-out `local` journals.
  `testing.ts` (`createPriorPersonTracker` in `testing-running.ts`) and `late/scope-change.ts`
  (`REPLAY_PRIOR_PERSON`) restore the leaving person's auth session only for the in-flight
  confirmed call and its confirming act (even when the person change lands between the confirmed
  run's entry and `notification-act`) without moving the arriving person's active scope.
- **Bundle room without raising ceilings:** moved `createProjectWorkCommand` (`scope/project-work.ts`,
  #5769) off `settings/settings.ts` into its own stage-B dynamic chunk in `late/index.ts` (still
  loading `project-work-rows.ts` on first call), keeping `late-settings` at 149,652 / 150,320 and
  `late` at 229,473 / 230,000 with zero ceiling raises (the 1,275-byte `project-work` chunk has no
  budget row of its own, matching `artifacts`), and added
  `packages/kernel/src/scope/project-work-failure.test.ts` for chunk load failure and retry recovery.
- **Tests and docs:** added `packages/kernel/src/apps/replay-confirm-person.test.ts` covering native
  and connected apps, app-raised calls, mixed claimed/unclaimed rows, prefix journals, signed-out
  local sign-in and sign-out, provider mode (sign-in, sign-out, private project preservation, and
  cross-tab `session-settle`), slot confirmations, legacy journals, and live forgery defense;
  updated `endpoints/loam/docs/phases/1-app-contract/spec.md` §7.6. Note: #5933 is still open, so
  `packages/kernel/src/apps/replay-checks.test.ts` and #5933's session note are not yet on `main`.
