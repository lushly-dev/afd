# A worker dialog attached open and refused stays out through a rebuild

- Date: 2026-12-29
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-6393`, for [#6393](https://github.com/lushly-dev/afd/issues/6393)

A worker view that attached an already-open dialog or select (or a container holding one) while its frame
did not have focus was refused by the renderer, which left the element out, but the SDK's own copy still
recorded it as attached. The next resync built from that copy and could attach and open it without anyone
asking.

`packages/sdk/src/remote-runtime.ts` now records each connected append's prior placement (`from`,
monotonic `slot`, and the source parent's `setText` clear counter) on elements whose subtree holds a
`violet-dialog` or `violet-select` (coalescing repeated appends at the end of the same parent, clearing
on detached or non-openable appends and on resync) and reverts the copy when the renderer refuses an `i`
operation with `focus`. A detached element whose attach is refused stays live and detached in both the
copy and the renderer, so the view's next writes (`setAttribute`, `removeAttribute('open')`, a later
`append`) apply to it and survive a rebuild instead of failing silently. A refused move of an
already-attached element restores it to its previous parent and sibling order; if that previous parent
was removed or cleared with `setText` before the refusal arrived, the element is forgotten as the
renderer forgot it, so the next write throws rather than failing silently. The renderer, wire format and
focus rule are unchanged.

A refusal does not say which append it answers, so an `i` refusal that crosses a later append across
different parents (or removal of the destination container, or moving an open child out of a detached
wrapper and attaching that wrapper in the same task while unfocused) can still disagree with the frame
until the next append or resync.

No Loam size limit was raised, and no row was added to `STATUS.md` or `decisions.md`. Verified on
2026-12-29 with `remote.test.ts` (whose added cases failed on `origin/main` before the fix),
`pnpm -F @lushly-dev/loam-web budget`, and the local gate plan.
