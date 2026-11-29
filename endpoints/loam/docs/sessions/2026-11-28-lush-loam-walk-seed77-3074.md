# A view editor's draft lost to a take-back or a group's reorder, with no moveBefore (#3074)

- Date: 2026-11-28
- Area: every other area
- Pull request: [#3086](https://github.com/lushly-dev/afd/pull/3086), on `lush/loam-walk-seed77-3074`, for [#3074](https://github.com/lushly-dev/afd/issues/3074)

The seeded walk's seed 77 failed invariant 15 at step 69 (`close-move`) now and then: "t6's view
editor has a new window, its unsaved work gone". The checker was right. Where the browser has no
`moveBefore` (seed 77 deletes it; Firefox and WebKit lack it), the editor area could re-insert a
view editor's frame, or the group holding it, while the view held a draft. That reloads the view
and loses what was typed while the tab stays marked. A person could lose unsaved work this way, so
this is a product bug, fixed in `chrome/src/editor/`. The walk and its checker are unchanged.

A DOM-move trace on the walk (every insert of a node holding a view editor, with its stack and the
area's groups at that moment) found the step-69 reload: `placeGroup` re-inserted `t6`'s group
because the page held `[g6, g4, g5]` while the state wanted `g4` first. `g6` was a held group that
an earlier move back had adopted as a new group: it keeps its place in the page, but the state
lists a new group last. Minimal cases then found four more ways to the same loss:

- **The group order.** `placeGroup` (now `group-order.ts`) never re-inserts a group holding a
  draft: the group in its place moves past it. Two such groups stay as they are, the page's order
  differing from the state's until one saves. It counts each group it does re-insert as its views'
  planned restart, all saved (`reloads` and `savedEdits`), as a saved move already is. Without
  that, a group moved just after its view saved was flagged, since the checker last saw it dirty.
- **A parked view taken back in another group.** A view hidden while its save runs waits in
  `#parking`. An agent's move of its tab to a new group took it back there with `place`, which
  re-inserted it. `#take` now asks `#stays` first, as the render's own moves do. The editor stays,
  and its tab is moved back to it with the usual toast. A person's move saves first, after
  waiting for the leave's save under way, so two saves of one editor never run at once.
- **A closed view's kept draft reopened in another group.** After another's close, a rejected
  save keeps the draft and reopens it in a tab, in the active group. The same `#stays` keeps the
  draft where it is, and the tab comes to its group. A reopen never saves the draft, and its toast
  says it reopens in its own group.
- **A second move back.** `moveAfterSave` cleared `moving` before its move back ran. A render in
  that call could then start a second move back, and a render could draw the new group's element
  before the held group was adopted as it, leaving an element no map held. The editor now stays
  `moving` until its tab is back or held, and the placeholder's Move back holds it the same way. An
  element drawn first for the new group goes, and its focus follows to the held group's tab.
- **A full area.** Asked for `new`, a full area answers with its last group, which has tabs of its
  own. The move back adopted that group's id for the held group, orphaning the real one. It now
  holds the tab there with the placeholder (S-1), as a refused move back does.

Tests, each seen failing before its fix: four Chromium tests in `references.test.ts`, under "a
view editor taken back by its tab in another group". In order: the parked take-back, the person's
move of a parked tab ("Frame was detached" without the wait), the reopen (it failed on the race alone
too, and its minimal case did in 4 of 6 runs) and the adopted group ahead of a drafted one. Six units in
`group-order.test.ts` cover the order, including the two layouts the review found would loop.

Failure rates, `test:walk`'s seeds 77, 7 and 5 (2026-11-28):

At the Windows machine's own pace neither place reproduced it: before the fix, 3 runs of the three
seeds and 6 more of seed 77 passed on the Windows machine, and 10 of the three passed in a container
from `loam-os-session:2898` (amd64, Docker Desktop on the Windows machine). With Chromium's CPU
throttled 4x, standing in for the lane host's pace, it did. The rows below count completed runs
only, leaving out the runs stopped to rebuild.

| Where, 4x throttled | Seed 77 before | Seed 77 after | Seed 5 after the walk's fix | Seed 7 after |
| --- | --- | --- | --- | --- |
| The Windows machine | failed 5 of 6, each at step 69 | passed 5 of 5 | passed 5 of 5 | failed 1 of 6 |
| The container (Linux) | failed 6 of 6, each at step 69 | passed 7 of 7 | passed 6 of 6 | passed 7 of 7 |

Seed 5's floor failed once in 3 runs after the product fix and before the walk's fix, and passed
in every run before it. Its one reopen comes at step 187, a `type-close-reject`, so whether it
comes depends on that step's timing. Seed 7's failure is the issue's other symptom. After the walk
settles, a trash is refused for closed tab `t3`, which the kernel still marks unsaved, while the
chrome owes it nothing. Seed 7 runs with `moveBefore`, so none of these paths applies to it. It was
seen on `main` before this change (in the issue), and it is filed on its own as
[#3081](https://github.com/lushly-dev/afd/issues/3081).

The walk's `type-close-reject` fix: the step rejected the newest held save 50 ms after an agent's
close, taken to be that editor's leave. On a slow host that save is not held yet, so an older one
was rejected and the reopen never came. When the closed editor held unsaved work and the close
succeeded, the step now waits until that save is held. Otherwise it waits 50 ms as before. It
makes no new random draw, so every seed's steps are as they were.

Budgets, under D115: `editorMinified` 37,000 to 37,800 (37,571) and `editorMoveMinified` 6,400 to
7,100 (6,772), recorded in `budget.mjs` and the documents specification's deviation 7.

Verified on 2026-11-28 on the Windows machine: `pnpm verify` passed all 19 of its steps on
`3704715ee`, among them `test:browser`, `test:walk` (all 15 seeds), `test:firefox`, `budget` and
`test:mounted`.

Not done: the issue's acceptance, ten full `test:walk` runs in a row in the session image on
the lane host, was not run; this session ran on the Windows machine, in a container from
`loam-os-session:2898` (amd64).
