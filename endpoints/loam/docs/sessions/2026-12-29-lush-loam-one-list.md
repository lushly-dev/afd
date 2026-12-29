# A project's page lists its documents together (#6504)

- Date: 2026-12-29
- Area: phase 2, documents (8.3)
- Pull request: the one that adds this file, on `lush/loam-one-list`

The `Documents` card of a project's page had a heading for each document type, with its count and its newest five. With
several apps that bring types, most of the card was `Font: 0`, `None yet`, `Icon set: 0`, `None yet`, and what was changed
last stood somewhere below. The project's panel has listed every type together since 2026-12-27 (`a8ceccae9`), so the page
now does too:

- one list of the ten documents changed last, each with its type's icon, its title and its date;
- a type without documents is not named, and a project without documents says `No documents yet` once;
- with more than ten, `Showing 10 of 24` and `Show more`, which lists 200, and 200 more at each press. The first row that it
  adds takes the focus, as in the documents section. The card shows as many when the page reads again.

The type is the icon's name for a screen reader, since the row has no other word for it. Where a connected app says the kind
of a document, that name and icon show in place of the type's, as in the panel (D271). A document of an app that is off is
listed too, with the common icon and no name, because Loam knows none then. The card left those out before, since it asked
for the documents of each type it knew.

`No app summarizes this project yet` shows only where the card doesn't.

The page reads the list again about a second after each change, also while someone uses it. So there is one card for each
project, `DocumentsCard`, and a document keeps its row through every read. The focus stays on its row, and a press during a
read is answered. If the documents could not be read, the rows stay, and the card says so with `Try again`. Of a project
that is closed to the person by then no row stays.

The card is a chunk of its own, `sections/project-documents.ts`, since the `sections` chunk had 15 bytes left. A home that
shows parts never loads it.

The reviews changed these:

- A link, `All 24 documents`, led to the documents section. That shows its list only with no tab open, so after opening one
  document from the card the link led back to that document. It also counted other documents than the list behind it, which
  has those that their app no longer has. `Show more` needs no other page.
- With every app off that has a type of document, the card was not there at all.
- A title written right to left stood beside the date, far from its icon.
- The kinds' names, above.
- The card was built anew at every read. That dropped the focus from a row, lost a press on `Show more` during a read, and
  after a failed read took the whole card away.
- `Show more` said nothing when it failed, and took the focus from someone who had gone on to another row meanwhile.
- The kinds were read through `keepers`, which asks each connected app too. The type's own templates name them.

Checked by `documents/new.test.ts` (the order, a change that goes to the top, `Show more` by keyboard and with a tab open,
1280 and 320 px, a long title and one written right to left, every app off; and with 410 documents the focus, presses and
failures during a read), `documents/connected.test.ts` (a document that its app no longer has is not on the card, and one of
an app that is off is) and `documents/connected-make.test.ts` (a kind's name and icon).
