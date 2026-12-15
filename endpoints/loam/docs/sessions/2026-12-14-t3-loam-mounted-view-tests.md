# Loam: kernel tests for a mounted view task's hold, hold-wait and transport wiring

- Date: 2026-12-14
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#5242](https://github.com/lushly-dev/afd/issues/5242) (follow-up from #5229 / #4944 part 2)
- Branch: `t3/loam-mounted-view-tests`

Changes:

- `endpoints/loam/packages/kernel/src/late/mounted-view-calls.test.ts`: added three integration
  tests using controlled promises and fake time (`AbortSignal.timeout` routed through Vitest fake
  timers) covering the `mounted.ts` wiring for a mounted view's own task:
  1. Hold release on task creation (`onCreated` -> `leave()`): a confirmation's `held.hold` acquires
     and sends `mailfix-draft-send` while a view task is still being polled past 60 s.
  2. Hold-wait timeout before dispatch (`dispatched` stays false until after `held.enter`): a view
     task timing out behind an active confirmation hold answers retryable `MOUNT_TIMEOUT` without
     dispatching, whereas a stalled `callToolAsTask` after the hold releases answers non-retryable
     `MOUNT_TIMEOUT`.
  3. Current transport lookup (`transportOf`): polls read through the replacement transport after
     `app-instance-refresh` rediscovery, and end non-retryable without polling again once a failed
     rediscovery marks the record failed or the kernel is disposed.
- Production code (`apps/mounted.ts`, `apps/mounted-view-task.ts`, `apps/mounted-release.ts`) is
  unchanged.

Review: Gemini 4 Neon (high) approved with no findings; Claude Opus 5.5 (high) approved with one
minor improvement (clarifying `nextDeadline` arming-order reliance across 60 s timers), applied as a
comment.

Verified 2026-12-14: `late/mounted-view-calls.test.ts` (16/16), isolated wiring-revert checks for
all three cases, kernel typecheck, Biome check, and repository verification gates.
