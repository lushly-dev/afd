# Loam bug sweep: hosted discovery, relay cancellation, atomic settle, and phase 3 nits

- Date: 2026-12-02
- Area: phase 6, hosts and distribution
- Pull request: [#3881](https://github.com/lushly-dev/afd/pull/3881)

Closed five Loam issues across phase 6 (`#3832`, `#3834`, `#3835`, `#3861`) and phase 3 (`#3844`):

- **#3834 & #3861:** Person-changing settles and sign-ins in `provider` mode trigger
  `startInstances()` once initial discovery has run, waiting behind the membership read.
  `createMountedHost.refresh()` is now person-aware: a refresh for a different person aborts
  and waits for the stale in-flight discovery, preventing an earlier person's catalog from
  installing for a later person or after sign-out. On sign-out with no subsequent sign-in, an
  in-flight discovery is accepted as bounded by `DISCOVERY_DEADLINE_MS` and discarded by
  `stale()` without installing or marking the instance failed (and aborted immediately on the
  next sign-in).
- **#3835:** `createRelayState` in `loam-host` stores a `Set<AbortController>` per
  `(person, instance, binding, id)` so duplicate in-flight JSON-RPC ids keep independent
  cancellation entries across both completion orders and `close()`.
- **#3832:** `agent-member-settle` collects all pending suspensions (deduplicating repeated ids)
  and writes them in a single atomic `store.batch` call, updating the in-memory cache only after
  the batch succeeds.
- **#3844:** Fixed the four phase 3 step 5 final-check nits: `KernelEvent.personChanged` keeps
  same-person membership settles from clearing persona title and rail emphasis;
  `RailBands.setEmphasis` skips redundant renders on unchanged emphasis and deferred refreshes
  while keeping I2's immediate clear on person change; `persona-sweep.test.ts` varies `project`
  and `landing` in `local` mode; and `persona-set` restores an undo's `appearance` when
  re-choosing the active persona without re-applying `held.defaults`.

Verified on 2026-12-02 (Node 26): targeted kernel, chrome, host, Chromium browser, and hosted
relay suites plus `pnpm -F @lushly-dev/loam-web budget` (all chunks within existing ceilings;
zero ceiling raises) and doc line/link checks.
