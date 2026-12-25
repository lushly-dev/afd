# A note that was never read is not saved over

- Date: 2026-12-25
- Area: phase 2, documents
- Pull request: on `lush/loam-notes-unread-save`, for [#5728](https://github.com/lushly-dev/afd/issues/5728)

When a note's first read failed, or had not answered yet, the Notes editor still took typing, and a save wrote that over
the stored note.

- **A save reads the note first** when no read has succeeded. If that read fails, the save is refused with its error and
  the draft is kept.
- **Text found under what was typed** shows the conflict notice, and saves are refused until the person chooses Keep mine
  or Use theirs. Nor is the draft staged when the page goes, since a staged draft is written on the next boot without
  asking: a page closed before the person chooses keeps the stored text and loses the draft. Other conflicts are as they were: a save still writes the draft over them.
- **A later change to the note** is taken as its first read, so the editor recovers without a save.
- **An embed added before the note was read** is kept beside the stored ones.

The tests are in `apps/notes/test/notes-editor-unread-save.test.ts`.
