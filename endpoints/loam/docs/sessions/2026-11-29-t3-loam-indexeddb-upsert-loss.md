# A view-state flush in pagehide lands under IndexedDB

- Date: 2026-11-29
- Area: every other area
- Pull request: on `t3/loam-indexeddb-upsert-loss`, for [#660](https://github.com/lushly-dev/afd/issues/660)

Phase 0's follow-up: the shell's `pagehide` flush was lost on a reload under IndexedDB, because
`IndexedDbAdapter.update` reads before it writes, and an unloading page gets no more IndexedDB
events. The issue's proposed fix, a blind `put` in `update` for the upsert tables, would have
dropped `update`'s merge, so the fix is in the write instead. `DebouncedPersistence` writes every
pending record in one `batch` of `POST`s, which the contract says replace a record whole (and
every adapter implements), and falls back to per-record `update` and `create` when the batch
fails. `IndexedDbAdapter.batch` requests each blind write (`POST` without `createOnly`, `DELETE`)
without waiting for an earlier one, and commits a batch of only those with
`IDBTransaction.commit()`. A failed request rolls the batch back from its error event, so it is
still all or nothing. In `provider` mode, `personalWrites` gives the personal store a `batch` that
keys each record by person, as `create` does, and leaves a dropped one out.

Verified 2026-11-29 on Node 26: `@lushly-dev/local-db`'s, `@lushly-dev/afd-view-state`'s and
`@lushly-dev/loam-kernel`'s suites pass. `pnpm check` failed only on a notes app test that timed out
under load and passed alone, and on `tests/consumers/pnpm.test.mjs`'s offline registry, which
failed because this machine's ambient pnpm was 12.23.0 rather than the pinned 12.22.0 and passed
with 12.22.0. `pnpm -F @lushly-dev/loam-web test:browser` failed on three files: `budget.test.ts`'s
A2 and A4, which were also over budget with `main`'s adapter on this loaded machine (A4 is
[#3371](https://github.com/lushly-dev/afd/issues/3371)); `console-violet.test.ts`, whose
`violet-server` was not built; and `first-paint.test.ts`, over the ceiling until the raise below,
after which it passes. Two kernel
test doubles that hold view-state writes back, in `apps/replay.test.ts` and `scope/scope.test.ts`,
gated only `update` and `create`, so they now also gate `batch`.

The IndexedDB tests count the `put`, `delete`, `commit` and `abort` calls made before any
IndexedDB event (fake-indexeddb delivers events as tasks, as a browser does), and
`scope/identity.test.ts` does the same for a flush through `personalWrites`. They fail on the old
code, which made 1 `put` where 2 were needed. A request that fails as an event (a unique index's
`ConstraintError`) rolls the batch back and is the failure reported. No reload in a real browser
was checked by hand.

Budgets (D115): first paint, with this change merged onto `main` at `7ffbd0ae3`, measured
360,821 bytes minified and 108,134 gzip (#3109 recorded `main` at 359,699 minified; before this merge the change measured
+1,288 minified and +430 gzip over `main`), so `jsMinified` was raised from 360,200 to 361,300 and
`jsGzip` from 107,800 to 108,500 in `endpoints/loam/packages/web/scripts/budget.mjs`.

Left: a flush that starts while an earlier one is still being written waits for it (flushes are
single-flight), so state changed in that window, about one transaction long, can still be lost
([#3403](https://github.com/lushly-dev/afd/issues/3403)).
An editor's save in `pagehide` still awaits IndexedDB events before its content is
requested: [#3399](https://github.com/lushly-dev/afd/issues/3399).
