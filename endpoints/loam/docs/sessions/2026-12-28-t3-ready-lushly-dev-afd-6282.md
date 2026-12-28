# A worker dialog refused for lack of focus stays closed through a rebuild

- Date: 2026-12-28
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-6282`, for [#6282](https://github.com/lushly-dev/afd/issues/6282)

A worker view that opened a dialog or a select while its frame did not have focus was refused, but the
SDK's own copy of the tree kept `open`, so the next resync opened it although nobody asked then.

`packages/sdk/src/remote-runtime.ts` now corrects its copy when an open is refused, as it did when a close
is. A refused open leaves the element as it was, so the copy keeps `open` when the frame has said the element
is open: its `open-change`, or a close it refused. An element attached open may say nothing (a select does
not), so the copy also counts the writes of `open` not refused since the last close, and drops `open` only
when none is left. A resync builds the element again, so both start over there.

Every select is now heard opening and closing, as every dialog was, so one the person closed is not taken for
open. An `open-change` that says open now writes `open` to the copy, so `show()` counts, unless the view has
closed the element since. The renderer is unchanged.

A refusal does not say which write it answers, so one that crosses a later write or a resync on the port can
still leave the copy wrong until the next write of `open` or `open-change`.

No Loam size limit was raised. Verified on 2026-12-28 with `remote.test.ts` in the SDK package, whose cases
for the fault failed before the change, `pnpm check` and `@lushly-dev/loam-web` `budget`.
