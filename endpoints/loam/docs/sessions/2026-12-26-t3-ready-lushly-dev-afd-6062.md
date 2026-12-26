# Concurrent checklist mutations and out-of-order editor reads keep every change

- Date: 2026-12-26
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6062`, for [#6062](https://github.com/lushly-dev/afd/issues/6062)

`checklist-item-add`, `checklist-item-toggle`, and `checklist-item-remove` each awaited `read(...)`
and then `write(...)` with no serialization, so concurrent handler calls on one checklist dropped
items, ticks, removals, and the `MAX_ITEMS` bound at the last free place. The checklist editor's
`read()`, `run()`, and add handler also lacked monotonic sequence guards, so an earlier slow
`checklist-get` or mutation response resolving late could revert the rendered list or erase newer
errors.

- **Per-document serialization in `apps/checklist/src/handlers.ts`:** all three mutations now run
  their read-modify-write through a per-document `serially` promise chain (cleaning up settled map
  entries and recovering if a store call rejects). `checklist-get` stays a single atomic row read
  without joining the write chain.
- **Monotonic sequence guards in `apps/checklist/src/editor.ts`:** separate `appliedList` and
  `appliedStatus` watermarks (plus `latestRead`) ensure stale reads and mutations never revert the
  rendered list or erase newer errors, while a failed read never blocks an earlier good read or
  pending mutation from rendering.

Verified on 2026-12-26 on Linux by `apps/checklist/test/at-once.test.ts` and
`apps/checklist/test/editor-reads.test.ts` plus the checklist unit suite, build, typecheck, and
token lint.
