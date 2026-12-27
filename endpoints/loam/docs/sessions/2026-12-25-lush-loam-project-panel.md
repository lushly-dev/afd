# One list for a project's documents, with folders people make

- Date: 2026-12-25
- Area: phase 2's documents and projects
- Pull request: on `lush/loam-project-panel`, for step 5 of [#6078](https://github.com/lushly-dev/afd/issues/6078)

- **What changed.** The panel beside the app rail was a tree of `Recent`, a branch for each document type and `Trash`. It is now one
  list of the project's documents, whatever their type, each with its type's icon, after the folders people made. No type has a
  place of its own. A filter, the order and `New` are on one row above it.
- **New.** Its menu was a heading for each app with `Blank …` under it. It is one plain list by name of what a person can make, each type
  by its own name, then `Folder`. A type with several templates has them under its name. Outside a project, what goes in One-offs is
  last, under `In One-offs`. The Documents page and the palette use the same names.
- **Folders.** A person makes one from `New`, names it, fills it, renames it and removes it, and what is in it stays in the project.
  Removing one that holds documents asks first, since it empties the folder for everybody and the shell has no undo to press.
  A document goes in by dragging, from its row's menu, by the keyboard alone, or by an agent. Everybody sees the same folders.
- **A folder is a part.** The parts of a project (D261) are its folders. The project's page shows each but those with
  `onPage: false`, as the panel makes them. A part listed before has no such field, so it stays on the page and is in the list as a
  folder. Nothing is migrated and nothing is lost.
- **Each person's own.** The order of the list and which folders are open are in `loam.documents~<actor>`, one view-state record per
  person, which nobody else reads.
- **Who works there.** A dot on a row marks a document an agent works in, from `kernel.activity` (D255), for a minute after its last
  call. A person's presence has no source until the collaboration service, so it is not shown.
- **Focus.** One rule, in `loam-tree`: the row that was acted on, else the folder it went to, else the nearest row, also when somebody
  else moved it. Focus the person has moved since, on another row too, stays.
  The rows' menu closes by the shared rule of #6137 (`closeContextMenu`): with no row left to go back to, as when its project has
  gone, focus goes to the section's heading.
- **The parts' form.** Its save goes on for its own project and person when another page has been opened meanwhile, and what came of it
  is said there. While the project's folders cannot be read it saves nothing, since a new part might be one of them.
- **Older journals.** Every change of parts recorded before this one replays the same. The words of two refusals changed, so a journal
  that holds one of those reports a difference there, as after other changes of a refusal's words. A test holds those two to that.
- **Moving to another project** (D265) is in a document row's one menu, after `Put in a folder`, and in a tab's. In an archived project
  a row does not offer it, as it offers nothing that changes; a tab's menu still does, and its dialog says why it cannot. After the move
  focus goes by the list's own rule, and an undo puts the document back in its folder.
- **Room.** The rows' menus, dragging and the dots are chunks of their own that load after the list, and what is done to a row is one that
  loads on its first use. A menu asked for before its chunk has come opens as it does, also where the button was let go of meanwhile
  (#5789). A row cannot be dragged until something would take it. Where a part does not load, a toast says that nothing was changed,
  and the next press asks for it again.
- **What was asked for, from where.** A menu and a drag hold their row, its project and the rows near it from the start, so a change by
  somebody else does not lose a choice. Whatever has to load or be read, a menu, `New` or a dialog opens only while nothing newer was
  asked and the person has not gone on. A choice that needs no answer, as `Trash` or a drop, is done all the same, as that person
  and in that project, also when the panel has gone. A cancelled dialog goes no further. The dialog of
  `Move to a project` does the same when the panel asks for it; from a tab's menu it still opens whenever it is ready.
- **A project closed in another window** says nothing of its folders (#6170): `document-list`, and an agent's `document-create`, ask
  who may enter it before they look for the folder. A list that cannot be read takes an open row's menu with it.
- **New, from anywhere.** What is chosen in the menu, the palette or the Documents page is made in the project the person was in then.
  It was made in the one they had gone to while its code loaded, which was so before the panel.
- **Left.** A folder in a folder, dragging several documents at once, and dragging on a touch screen, where the menu does it.
