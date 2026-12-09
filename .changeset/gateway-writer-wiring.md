---
"lushly-botcore": minor
---

### Added

- **The factory uses the gateway's writer tokens** (lushly-dev/afd#4365, step 1b). Nothing that works today is refused.
  - **Cells.** `cell-attach` with a worktree issues the cell's own writer, bound to its branch, into `<worktree>/.factory/cell.token`, and `factory-cell` prefers it to the host's `cell.token`. A cell with neither is refused `WRITER_MISSING` until the foreman attaches it.
  - **Sessions.** `factory-cell` on the session route issues the session's own writer at its first review record, queue push or inbox hand-off, and keeps it in `.factory/session-writer.token`.
  - **Revocations.** `lane-drop`, `cell-park` and the lane's landing revoke the branch's writers.
  - **The lane.** The adapter setting `review_writer = "bound"` (the default stays `any`) accepts only a review recorded by the queued branch's own writer.
  - **The audit.** `gateway-audit` adds `withoutWriter`, the reviews and queue pushes made by a token that is no writer, by actor.
