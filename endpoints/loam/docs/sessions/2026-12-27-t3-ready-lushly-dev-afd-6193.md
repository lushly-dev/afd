# Persist first Loam view-state choices immediately on leading edge (#6193)

- Date: 2026-12-27
- Area: phase 2, documents and shell view state
- Branch: `t3/ready-lushly-dev-afd-6193`, for [#6193](https://github.com/lushly-dev/afd/issues/6193)

In Safari's engine (WebKit), layout and list choices (such as the documents list sort order or
sidebar width) made within the 300 ms `ViewStateRegistry` persistence debounce were lost when the
window closed immediately: `pagehide` calls `kernel.flush()`, which starts the IndexedDB batch,
but WebKit terminates the page before the unload-time IndexedDB transaction commits.

`leadViewStateWrites` and `wireLeadViewState` in
`endpoints/loam/packages/kernel/src/late/view-state-lead.ts` wrap `viewState.notify` in Stage B so
the first change to any idle view-state record calls `viewState.flush()` at once, starting the
IndexedDB write while the command runs rather than waiting 300 ms for `pagehide`. Repeated changes
to the same record within the 300 ms window stay on `ViewStateRegistry`'s trailing 300 ms debounce
and coalesce into one write. `writeLayout` in `late/shell-commands.ts` also coalesces `agents` and
other `loam.layout` fields into one `viewState.set` when both target `loam.layout`, so commands
that update both (including `layout-reset` undo) flush atomically on an `orderedWrites` store.

Cooldown timestamps are tracked per record using wall time (`Date.now`, never consuming
`deps.clock`), cleared on person switch and during `personalWrites`'s `quiet` resets, and disabled
during journal replay and on principal-gated server kernels. Because writes stay on the existing
`personalWrites` -> IndexedDB path with no `localStorage` copy, person isolation and account
deletion remain handled by the existing store boundaries.

Known remaining limitation: a pointer drag sends `resize-preview` (CSS only) and one
`resize-commit` on release, so its final width is a leading write and is saved. What can still be
lost on an immediate Safari close is a second write to the same view-state record within 300 ms of
an earlier change — for example, repeated keyboard arrow resizes on a resize handle, or opening a
folder and then changing the documents list sort order within 300 ms — if `pagehide`'s flush does
not commit before the window closes.

Verified on 2026-12-27: unit tests in `view-state-lead.test.ts`, `kernel.test.ts`, and
`hosted.test.ts`; `@lushly-dev/loam-kernel` `typecheck`; engine test
`endpoints/loam/packages/web/test/browser/engines/view-state-pagehide.test.ts` (10/10 in Firefox
locally; in a local probe against cached Linux WebKit-2370, the order, sort, and width assertions
failed 0/2 without the fix and passed 10/10 with it, while `errors` hit an unrelated CSP style
error present in that older Linux WebKit build); and `@lushly-dev/loam-web budget` (no ceiling
raises). Full pinned macOS WebKit-2388 verification runs in `loam.yml`'s `WebKit suites` CI job on
the PR.
