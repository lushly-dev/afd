# A conflict ends when the other change is undone

- Date: 2026-12-25
- Area: phase 2, documents
- Pull request: on `t3/ready-lushly-dev-afd-5729`, for [#5729](https://github.com/lushly-dev/afd/issues/5729)

When another caller changed a note under an unsaved draft and then undid the change, the Notes editor kept its conflict
notice. Use theirs then put the undone text in the editor and marked it saved, though it was stored nowhere.

- **The notice goes** once a re-read finds the text the draft was based on. The draft stays, as an unsaved edit.
- **Text the person has not seen still asks.** When the first read found text under what was typed (#5728), the notice
  stays until the person chooses, and Use theirs takes the text now stored.

The tests are in `apps/notes/test/notes-editor-undone-conflict.test.ts` and `notes-editor-unread-save.test.ts`.
