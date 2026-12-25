# A save keeps a conflict that arrived while it ran

- Date: 2026-12-25
- Area: phase 2, documents
- Pull request: on `t3/ready-lushly-dev-afd-5950`, for [#5950](https://github.com/lushly-dev/afd/issues/5950)

Every successful save in the Notes editor cleared its conflict notice, even for a change that arrived while the save was
running. The next save then wrote over that change without the person having chosen.

- **A save clears only the conflict it began with.** One that arrives while it runs stays, and the note counts as
  unsaved. That save is rejected with `CONFLICT`, even when its text was stored, since the shell lets a closing editor
  go once its save resolves. Later saves and the `pagehide` draft are refused too, until the person chooses Keep mine or
  Use theirs.
- **The note decides what each choice means.** When a re-read during the save finds other text, the editor reads the
  note again once the save is stored. If the note holds the other change, Use theirs takes it and the draft is clean.
  If the save had already replaced the change, Use theirs brings its text back as an unsaved edit.
- **A conflict shown before a save began** is as it was: the save writes the draft over it.
- **Not covered:** a change that is written and replaced before the editor has read it. No conflict was ever shown.

The tests are in `apps/notes/test/notes-editor-inflight-conflict.test.ts`.
