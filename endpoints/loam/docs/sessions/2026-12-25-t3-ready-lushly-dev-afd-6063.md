# Notes reads once, in order, and writes one at a time

- Date: 2026-12-25
- Area: phase 2, documents
- Pull request: on `t3/ready-lushly-dev-afd-6063`, for [#6063](https://github.com/lushly-dev/afd/issues/6063)

Three faults in Notes' own code could lose what a note held, or show an older version of it.

- **One read as an element opens.** The editor, embed and inspector observed `document`, so FAST called
  `documentChanged`, the shell's own hook, as the property was set: a second read, begun before the element connected.
  If that read answered before the text area existed, the note opened blank and unsaved, and the next save wrote the
  blank over it. The embed and inspector no longer observe `document`. The editor's title needs it, so the editor
  observes it under another name. An app's element must not have both an observable and a shell hook of the same name.
- **The blank note was not reachable through today's `mount.ts`.** It sets `document` and connects the element in one
  turn, so the text area exists before any read answers. A Chromium run through `LoamMount` showed two reads for each
  element before the change and one after, and the stored text both times. The tests cover the gap between the two.
- **The newest read wins.** A re-read that answers after a later one no longer replaces its text or raises a conflict
  about a change already undone. While a save runs, an older read can still raise a conflict: it may hold the only copy
  of text that the save has replaced.
- **`notes-content-set` and `notes-import` write a document one at a time,** each reading the note as the one before
  left it, so a text-only write keeps embeds added at the same moment and its undo restores them. The kernel already ran one
  document's writes in order, so this lost embeds only where handlers are called directly: the queue is a second guard.
  A write the kernel has given up on holds up no later one.
- **Not covered:** two pages writing the same note at once, as the order is kept within one page; and an embed another
  caller adds while the editor saves, or while its draft has unsaved embed changes, since the editor always sends its
  own list of embeds.

The tests are `notes-document-observable`, `notes-editor-reads`, `notes-handlers-at-once` and
`notes-editor-inflight-conflict`, in `apps/notes/test/`.
