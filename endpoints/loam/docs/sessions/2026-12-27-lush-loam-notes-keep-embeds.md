# Notes keeps an embed added elsewhere when a note is saved

- Date: 2026-12-27
- Area: every other area
- Pull request: on `lush/loam-notes-keep-embeds`, for [#6087](https://github.com/lushly-dev/afd/issues/6087)

The Notes editor sent its own list of embeds with every save, so a save could remove an embed an agent or another
editor had added since the editor last read the note. Nothing told the person.

- **A text-only save leaves `embeds` out.** `notes-content-set` then keeps the stored list, read and written in one
  step of its per-document queue (#6079), so an embed added before the editor heard of it stays.
- **A save that changes embeds combines them.** The editor reads the note's embeds just before it writes, then
  applies the person's additions and removals to that list (`combineEmbeds` in `notes-editor.ts`). An embed the person
  removed stays removed. When the person also reordered the ones they had, their order wins for those, and embeds
  added elsewhere go at the end. The editor's own list cannot be reordered today, so only the unit covers that.
- **That read is part of the save.** Other text read while it runs is a change the save has not settled: the save
  is refused with `CONFLICT` and writes nothing. If the person takes the other text meanwhile, the save writes it. A
  read that fails refuses the save, as a failed first read does, since an older list would remove what was added
  since. A combined list over the 20 a note holds is refused (`NOTE_EMBEDS_FULL`) rather than cut.
- **After the save** the editor takes the embeds from the command's own answer, which says what it stored, so it is
  right even when the note cannot be read back. Embeds the person changed while it ran are applied to that list, so
  an embed added elsewhere does not read as one they removed.
- **`pendingSave()`** carries `embeds` only when the person changed them, combined with the newest list the editor
  has read, since it cannot read the note as the page goes. A list over 20 stages the text alone, or nothing when
  the text is unchanged, so no old text is written on the next boot.
- **Undo** restores the text and embeds stored just before the save, as the command's `undoArgs` already did.
- **Two pages writing one note at once.** This cannot happen in the shipped shells. Tabs of one browser profile on
  one origin, local or hosted, share one IndexedDB, and a second gets no kernel, since the journal's writer lock
  refuses it (phase 0, 6.6; `packages/web/src/host.ts`). The desktop runs one instance and locks its store file
  (phase 6, 10.5 and 10.6). A hosted page runs Notes' handlers in its own browser kernel, because the server kernel
  refuses app code (phase 6, step 4, deviation 5), and pages in different profiles or browsers share no note store.
  So no fix was filed.
- **Left open:** an embed another caller adds between the editor's read and its write, a window of one command call,
  is still lost when the person also changed embeds. Closing it needs the command to take the person's changes rather
  than a list, which the issue rules out (the schema stays as it is).

Verified on 2026-12-27 with `pnpm -F @lushly-dev/loam-app-notes test` (101 tests). The new
`notes-editor-embeds-elsewhere.test.ts` drives the editor through Notes' real handlers, gating its reads and saves to
hold each race open. Seven of its first cases failed on the old editor, and the review's cases were proven against
the reviewed tree. The two in-flight and unread-save harnesses now keep the stored embeds when a save leaves them
out, as the command does.
