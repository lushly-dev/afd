# Say who each project is for, and what it is for

- Date: 2026-12-24
- Area: phase 2's projects
- Pull request: on `lush/loam-project-purpose`, for step 1 of [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** A project can hold a customer and a sentence of purpose. A person gives them with a new project or edits them
  on its page, and an agent sets them with `project-create` and `project-update`. A project with no customer is the team's own.
- **Finding a project.** `project-list` searches the name, slug, customer and purpose for every word given, filters by customer,
  sorts four ways, and counts the projects each customer has. The Projects page's filter uses the same search.
- **One customer, however it is spelled.** Two spellings that differ only in case or accents are counted and filtered as one, and
  each project keeps what was typed. The first version rewrote a spelling as it was saved; both reviews showed why not to: it
  could not be corrected, an undo gave another spelling back, and two writes at once did not replay.
- **Project writes take turns.** Two at once could take one slug, or lose each other's field. That was so before this change. The
  second review found what the first version of the turns left open: a call stopped while it waited still wrote, a write whose
  chunk never loaded held up the rest, and a refusal could be journaled before the write that caused it. The third found the same
  of an agent, which is refused before its call reaches a turn, and of a call stopped while it waits to be journaled: a write
  now keeps its place in the journal, stopped or not. The next three found the same between an agent's check and what follows
  it. Ordering the checks closed some of those and opened others, so the rule is now simpler: a replay takes the decision an
  agent's call journaled, whatever its checks say then, since a call is decided only after it passed them. Only a call its
  check refused is refused by it again, so it goes after the writes that caused that. A turn has no time limit, since a write
  let through while the one before it may still land is the fault the turns are for.
- **A save that ends late.** What a write does on the Projects page belongs to the form, page and person it came from. One that
  ends elsewhere says in the status line what it did, by the project's name, and changes nothing else: no form closed, no words
  lost, no focus moved. It says nothing to the next person, who finds the form and the filter empty, nor names a project the person
  can no longer open. A person whose role alone changes keeps what they are typing: that may come at any moment, inside their own
  create too. An answer older than what the page shows changes nothing, and what a person typed while they saved is told
  from what the form opened with, so it undoes nobody else's change.
- **Clearing a text stores `null`.** The store merges a record as it is written, so a field left out would have come back at the
  next start.
- **What an app sees.** Neither text: the `projects` grant names a project, not whose work it is.
- **Room.** Creating and changing a project is now a chunk of its own, loaded by the first of them, so the kernel's `late` chunk is
  smaller than before the change.
- **Left for step 2.** Sorting by the latest work in a project, which nothing records yet: `updated` is when the project's own
  record last changed.
