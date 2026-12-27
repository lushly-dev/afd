# Name the projects closed to a person

- Date: 2026-12-24
- Area: phase 2's projects
- Pull request: on `lush/loam-closed-projects`, for [#5769](https://github.com/lushly-dev/afd/issues/5769)

- **What changed.** A project that only some people can open was invisible to everyone else. Now the Projects page ends with
  `Closed to you`: its name, and who can add the person. An agent reads the same from `project-work-list`.
- **Only the name.** No slug, customer, purpose, people or work, and not that it was archived. A project whose name says too much
  is given a code name. Every command still answers a closed project as one that does not exist, but where an owner changes who
  is on it, as before.
- **Before this**, a name was read by the project's own people alone. A project restricted earlier is named to the team from this
  release on, so a name that should stay private is changed first. The project's own page says that everyone sees its name.
- **Who is told.** Whoever could open the project if it were not restricted. An agent member kept to some projects hears of no
  closed one, and neither does anyone outside the team or signed out.
- **On a team's server** a page holds no record of what is closed to the person, so the server sends the names with its other
  records, and the page keeps them for that person alone. An agent connected to the server cannot ask for them yet.
- **Two releases at once.** A page left open over an update refuses a snapshot with a field it does not know, and would have lost
  its projects. So a page asks for the names, and an older server that refuses the question is asked again without it.
- **Once.** Both lists are made in one step, on the server, in the copy and in the answer, so a project somebody opens or closes in
  between is told as one or the other, and a replay says the same.
- **How many.** The page shows 200 and searches those it was given. An answer holds 48 KiB of names at most, and says how many there
  are in all, and the page says how many a search could not look at. The command searches every name its kernel holds, which is all
  of them, but on a hosted page that had no room for them and keeps their number alone.
- **Left.** Who can open a project is chosen by command (`project-update`), since no page does it yet.
