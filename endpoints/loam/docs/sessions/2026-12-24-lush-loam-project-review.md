# Open a project on where it stands

- Date: 2026-12-24
- Area: phase 2's projects
- Pull request: on `lush/loam-project-review`, for step 4 of [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** A project's page was its name and a card for each app. It now opens on where the project stands: what it is
  for, what needs the person, what is ready, who worked on what last, and which parts have nothing to show yet. Below that is each
  part it is made of, which opens to the work in it, and the latest work.
- **Parts.** A project may list what it is made of, 24 at most, each ready or not. A document is in one part or in none. Nothing
  works out that a part is ready: a person or an agent says so.
- **Small changes stay on the page.** Marking a part ready, putting a document in another part, and naming, ordering, adding and
  taking out parts. What a person is typing in that form stays while the project changes around it, and saving changes only what
  they changed: a title saved leaves another person's new order, and an undo leaves what others did since.
- **An agent reads the same records** from `project-review-get`, and changes parts with `project-update` and `document-update`. The page
  offers to ask the copilot to suggest the parts, or to start one: it writes the request in the message box, and the person sends it.
- **The sentences are not a model's.** They are made from the records, so they cost nothing and say only what is so. They do not
  say that somebody is at work now, or that nobody has begun: the records cannot tell.
- **What it leaves out.** What `project-work-list` leaves out, and for the same reasons: work that makes no document, and on a hosted
  page a colleague's.
- **Room.** The page, the form and what the command reads are chunks of their own, loaded when first used.
- **Left.** A reference to copy from any project, part, document or place, to give an agent (step 5).
