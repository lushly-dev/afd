# Tasks and Tally keep edits and ignore late reads

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6064`, for [#6064](https://github.com/lushly-dev/afd/issues/6064)

Three UI state bugs in `apps/tasks/src/elements.ts` and `apps/tally/src/elements.ts`:

- **`TasksMain.add()` keeps the user's input on failure.** `#run()` now returns whether the command succeeded, and `add()` clears `field.value` only on success when the field still matches the submitted title, so a refused title (such as one over 120 characters) can be shortened and retried and newer typing during an in-flight add is preserved.
- **`TasksMain.#read()` populates the rename field after FAST flushes and preserves in-progress edits.** Tracking the synced task id and last synced title avoids overwriting an edited rename field on unrelated task changes, awaits `Updates.next()` on first selection so the `when`-mounted `rename` control is bound before writing, replaces abandoned drafts when switching tasks or reselecting the reused control, and resyncs cleanly when `renameTask()` succeeds.
- **Monotonic `#reading` turn counters and disconnect guards protect `TasksMain`, `TallyMain` and `TallyHistory`.** Late `tasks-list` and `tally-get` responses that resolve out of order or after `disconnectedCallback()` are ignored and never overwrite newer state or push stale totals through `status-item-set`.

Regressions are in `apps/tasks/test/elements.test.ts` and `apps/tally/test/elements.test.ts`. Verified on 2026-12-25 on Linux by the Tasks and Tally unit suites, typecheck, build, token lint, `pnpm check`, and `report-test-changes.mjs --prove-added`.
