# Loam: a mounted call past its deadline says its work may still finish

- Date: 2026-12-13
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#4944](https://github.com/lushly-dev/afd/issues/4944), part 1 of 2 (the issue stays open for part 2)
- Branch: `lush/mounted-long-call`

A mutating mounted command that passes the kernel's 60-second deadline after it was sent used to fail
`MOUNT_TIMEOUT` with "Retry, or run app-instance-refresh." and `retryable: true`, though the server
usually finishes the work: a person following the suggestion ran it twice.

Changes:

- `endpoints/loam/packages/kernel`: `MOUNT_TIMEOUT_UNSETTLED` in `apps/mounted-failures.ts`, which
  `apps/mounted.ts` answers for a mutating command the instance was sent (a view's `tools/call` and
  every other caller, the hosted relay's `MOUNT_TIMEOUT` included), and `apps/mounted-tasks.ts`
  answers when `task-start`'s `callToolAsTask` times out on a mutating command. Reads, and calls that
  timed out before they were sent, keep the retryable answer.
- Phase 5's 9.3 gained the 2026-12-13 amendment for #4944, which records part 1 and says part 2 is
  not built.

Verified 2026-12-13: `late/mounted-view-calls.test.ts`'s #4944 case failed before the change (the
view got `retryable: true` and "Retry, …") and passes after it, with the server's late change seen;
`late/tasks.test.ts`'s T-K5 asserts `retryable: false` for `mail-sync`.

Not done: part 2, a way for a view to run a command over 60 seconds and get its result, with its
Chromium test against the mounted fixture server and 9.3's record of the way chosen and its limits.
