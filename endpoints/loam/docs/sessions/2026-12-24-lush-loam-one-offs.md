# Make every document in a project, and give small things one to share

- Date: 2026-12-24
- Area: phase 2's documents and projects
- Pull request: on `lush/loam-one-offs`, for step 3 of [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** A note or a checklist could be made outside every project, where nobody would look for it. Now a document is
  made in a project. A type whose documents belong to the workspace says so in its own `scope_levels`.
- **Where small things go.** One-offs, one project that everybody shares. Outside a project, New offers each type under
  "Notes in One-offs", makes the project the first time and the document in it. The palette and the Documents page say the
  same, and the Projects page has a button for it.
- **Why it is an ordinary project.** It needs no command, record or migration of its own: it is found by its slug, and can be
  renamed, archived or given a purpose like any other. An agent asked for a note outside a project is told to name one, and that
  `one-offs` is there for small things.
- **What was already made** outside a project stays there and works as before. It can be moved into a project, and that move offers no
  undo, since there is no way back.
- **Apps with no document type** needed nothing. One that is project-only is already dimmed outside a project, with the reason.
- **Tests.** The suites whose subject is the editor area or the documents section run Notes and Checklist with a type made at both
  levels, as a type may say (`packApp(…, 'anywhere')`). New's tests run Notes as it ships.
- **Two reviews** found thirty-two faults, seven of them the same. The ones that mattered: a document could land in the project the
  person went to while One-offs was being made; a restricted project with that slug was used as if everybody could see it; the
  Documents tree lost the branch of a type once made outside a project, so older documents could not be reached there; and a
  scaffolded app with a kit document failed its own test. Each fix is held by a test that fails without it.
- **Two pages at once.** `project-create` now reads the store before it gives a slug away, so a page left open does not make a second
  One-offs: it is told to reload. A replay answers that refusal from its record, since it has no other page. Two that press in the
  same instant still could: a second writer on one store is phase 6's.
- **Later reviews** found that signing out on a page of this computer's own, which marks no change of actor, was not noticed: New stayed
  open for the next person, and a note begun by one was made as the other. Every step of a choice is now a call of the kernel's
  `personCall()`, which is the person's alone: once they have left it is refused, also in the moment before the page hears that they
  have. A first guard in the page itself listened for the sign-out, so it missed that moment. A call that had already begun still
  runs, as its person. A failure is said the same way, in a toast, so nobody is told of another's. They also caught the refusal above, first written so that a replay went another way.
- **Left.** There is still no way to move a document by hand, only by its command ([#5775](https://github.com/lushly-dev/afd/issues/5775)).
  An app made in the builder runs in no project, so its documents are still made outside one
  ([#5776](https://github.com/lushly-dev/afd/issues/5776)).
