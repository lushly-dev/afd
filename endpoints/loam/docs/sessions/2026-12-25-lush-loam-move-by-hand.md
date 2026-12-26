# Move a document to a project by hand

- Date: 2026-12-25
- Area: phase 2's documents
- Pull request: on `lush/loam-move-by-hand`, for [#5775](https://github.com/lushly-dev/afd/issues/5775)

- **What changed.** `Move to a project` is in a document's menu, on its row on the Documents page and on its tab. A dialog searches
  the projects the person can open. The toast after the move opens the document where it went, and undoes the move when it can be.
- **What it says first.** A document from outside every project cannot be moved back out, so the dialog says so before the move.
- **A refusal** is said in the dialog, with what to do next, and the person can choose again.
- **It goes where the person last chose.** A choice that has gone leaves nothing chosen, and Enter waits for every search begun.
- **It is for whoever asked.** Every call is theirs, so a sign-out ends the dialog, its toasts and their Undo.
- **It says what happened.** Names come from the command's own answer: the project that is archived, where an undo put the document,
  and that it was already there. An undo puts nothing back once the document has been moved again.
- **Undo is new to Loam's toasts.** Only the page gives a toast one. `toast-show` is as it was, so an app or an agent cannot.
- **Room.** The dialog is a chunk of its own. The two menus only ask for it with an event, and the `surfaces` chunk loads it, since
  the `documents` and `editor` chunks are nearly at their limits.
- **Left.** Undo reads where the document is, then moves it. A move by somebody else between the two is undone with it, until
  `document-move` can be told where the document must be. An undone move does not reopen the tab that it closed. Trash and Restore
  could have the same Undo.
