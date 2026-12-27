# Show every project on one page, by customer, with who is working on it

- Date: 2026-12-24
- Area: phase 2's projects
- Pull request: on `lush/loam-project-hub`, for step 2 of [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** The Projects page was a table with a filter. It is now a hub: every project a person can open, grouped by
  customer, with who last made or changed what in each and when. One search finds a project by any word of its name, customer or
  purpose, or by a person on it; menus choose a customer, a person, and what is archived; and a list can be arranged by customer,
  by the latest work or by name.
- **Who is working on what.** `project-work-list` reads it from the documents' own records: who made or last changed one, and when.
  Nothing more is written as people work, and there is no second record to fall out of step. An agent asks the same command and
  finds the same projects, since the page searches with the command's own function, but for one found by a person who is not
  among the latest 200 on it, whom the page is not told of.
- **What it leaves out.** Work that makes no document, and documents in the trash or archived. A person the team no longer lists is
  "Someone who left". On a hosted page, a colleague's work too, until documents are shared: each browser holds its own
  person's, so the page never says that a project has none.
- **Who sees it.** Only projects the person may open, as before. An app may not ask: the answer names documents across projects.
- **Hundreds of projects.** The page reads the list, 200 at most at a time, and searches what it holds, so typing asks for nothing. A customer shows
  five projects until the person asks for the rest, and a plain list a hundred.
- **Choices stay for the visit.** A person who opens a project and comes back finds the same search and menus. The next person to
  sign in finds none of it.
- **Room.** The hub, and what the command reads, are chunks of their own, loaded when first used. The command's definition is in
  `late-settings`, since `late` had no room for it.
- **What five reviews found.** Forty-five faults and gaps, the worst of them: what the last person saw or typed stayed on the page
  while the next one's list was read; the command kept its place in the journal while it waited for the team, so a write
  meanwhile did not replay; a team of more than 2,000, or one that could not be read, was said to have left; and a project
  just made took focus, and the search, from a person who had begun to look for another.
- **Left.** Whether a person outside a private project sees its name on this page, which the hosted server decides too, is a step of
  its own.
