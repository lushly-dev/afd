# Replay handles four more confirmation and read overlaps

- Date: 2026-12-27
- Area: phase 1, the app contract
- Pull request: on `t3/ready-lushly-dev-afd-6038`, for [#6038](https://github.com/lushly-dev/afd/issues/6038)

Follow-up to [#5834](https://github.com/lushly-dev/afd/issues/5834) / PR #5974. All four overlaps listed in #6038 were
reproduced against `main` (`261b87d7c`) with failing tests first, then fixed in replay code alone without changing live
behaviour or the journal format.

- **Case 1 (`confirmation-list` during a confirmed run).** Live, the running confirm claims the question so
  `confirmation-list` omits it; in replay the claim was absent before the confirm journaled. `testing-running.ts` now
  holds the claimed question during `confirmation-list` once the confirmed run has begun (or accepts either outcome
  during the `[begun(act), begun(run)]` claim window).
- **Case 2 (overlapping `notification-read` calls).** Live, a `{ read: 0 }` call skips `wroteOrder` and journals ahead
  of the overlapping writer, or two concurrent reads split a set of notices. `testing-running.ts` temporarily marks
  unread notices accounted for by overlapping later `notification-read` entries (matching wall-clock duration past the
  last clock read, workspace, scope access and source filter), and reconciles `readAt` when `notification-read`
  overlaps a post-run `notification-act` or `prompt-settle`.
- **Case 3 (app switched off or trust lost while its confirmed call runs).**
  - Native app switched off (`workspace-app-set` `enabled: false`): reproduced across agent inbox, app inbox, native
    app-to-app calls (both called app and calling app switched off mid-run), palette slot (`cnf_*`) and copilot group
    confirmations. `testing-running.ts` temporarily restores `overrides.enabled` on `workspaceApps` (never `trusted`)
    for that one in-flight confirmed run, proved by call order, overlap with the disabling transition, and kernel
    execution/settlement evidence (not error code alone), and restores `enabled: false` immediately after. Later calls
    and later group items stay refused.
  - Connected app switched off or losing trust: already replayed cleanly on `main` for single confirms (and the last
    item of a group) because mounted calls carry `context.replay === 'recorded'`. No trust override is ever restored on
    replay; any call or confirmation attempted after trust loss remains refused.
- **Case 4 (`confirmation-group-act` first question confirmed or declined alone right after the planning check).** Live,
  the group passes `list(table)` while item 1 is still pending, then `host.answer(ids[0])` finds item 1 claimed or
  settled and returns `success: true` with `CONFIRMATION_GROUP_CHANGED` on item 1. `testing.ts` exposes a replay-only
  `afterList` hook on its wrapped `DataAdapter` so `testing-running.ts` keeps item 1 pending during the planning list
  and claims/settles it right after, when an overlapping alone confirm (started after the group began) or standalone
  decline of item 1 exists.
- **Replay-only wiring:** `testing-running.ts`, `testing.ts`, `replay-internals.ts`, and a guarded `if (internals.replaying)`
  `replayScope` hook in `kernel.ts` (cleared when replay finishes). Live execution and journal format are unchanged.
- **Limits left as they are:**
  - Multi-item copilot group on a connected app where trust is lost while item 1 runs: live `journal-wrappers.ts` marks
    `confirmation-group-act` `unreplayable: true, lossy: true` because item 2 is refused `COMMAND_NOT_EXPOSED` before
    the journal middleware. Replay refuses unreplayable journals as before; changing that requires live changes out of
    scope for #6038.
  - Pre-existing `journal-order.ts` reordering where a no-op mutation (`notification-act`, `confirmation-withdraw`,
    `confirmation-group-act`, or `notification-read` returning `0`) observes an earlier non-running mutation (`decline`
    or `withdraw`) and skips `readOrder` because `call.mutation && !refused`. Fixing that requires live `journal-order`
    changes outside #6038.

Verified on 2026-12-27 on Linux by `packages/kernel/src/testing-running.test.ts` (91 tests, including tamper tests for
all four cases), 1,800 random overlapping journals covering `#5834` and `#6038` (1,800/1,800 passed, 0 failures), and
the `@lushly-dev/loam-kernel` build, typecheck and test suites.
