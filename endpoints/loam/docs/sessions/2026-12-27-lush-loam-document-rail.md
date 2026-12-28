# Take an app that makes documents out of the rail

- Date: 2026-12-27
- Area: phase 2's rail and documents, and connected apps
- Pull request: on `lush/loam-document-rail`, for step 4 of [#6078](https://github.com/lushly-dev/afd/issues/6078), on
  top of step 3

- **What changed.** A connected app has no icon in the rail while New has a line for one of its types. New is the way to it, as it
  is to notes. D272 has the rule, and says why.
- **Which keep theirs.** An app with no documents, one that only lists them, one that declares `[ui.surfaces.rail]`, and one
  that Loam refuses, whose icon says why. A second instance of an app keeps its icon too, since the first has the types.
- **One whose icon comes later.** Only a connected app can say that a command it names does not run as Loam needs. New loses its
  line then, and the icon comes, in its place in the person's order. The others stay as they are and keep focus.
- **One rule, in one place.** The deployment writes the first frame's apps, and the kernel the next's. Each worked this out for
  itself. Both now call `inRail` in `@lushly-dev/loam-manifest`, so an icon does not come and go as the page starts. The kernel asks
  `offeredOf`, which New goes by for its lines, so the two cannot differ.
- **Search opens an app.** `Open <app>` is a row for every app but the one that is open, found by its title or its instance's name.
  It is above that app's own commands, and an agent finds it in `palette-search` too. Where the app does not open the row is
  dimmed and says why, in the words the icon had. It says nothing of a project the caller may not enter,
  and the shared store decides that, so a project that another window has closed is not named either (#6170). Where the store
  cannot be read these rows are left out, as they are when their chunk does not load, and search answers with the rest.
- **One command, one name.** The rail, New and what runs an app's command look it up in one place, `commandOf`: the command of that
  very name, and another spelling only where the app has none. So an icon cannot say something else than New does.
- **The start page** says `Choose a project`, or in a project `Choose a document`, where there are apps and none has an icon.
- **Where it says that it is not connected.** In New, on its rows, in its document's tab with `Connect again`, and in search. Its
  icon was one more place, and that one is gone. That it has stopped shows once Loam next asks it something: opening New or search
  does not ask it.
- **The start page's list and the bar of a narrow window** show what the rail shows, so such an app is not there either.
- **A person's own order** keeps the app's place. The settings list only what is in the rail, and put what they do not show after
  it when the person moves something.
- **Size.** No limit changes. The rows are a chunk of their own, which the first search loads, since `late` is almost full.
  Joining three checks that said the same twice, in the rail and in the persona's search, made room for the rest.
