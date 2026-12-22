# Component Briefs: does checking its own page help an agent?

The trial that [#5569](https://github.com/lushly-dev/afd/issues/5569) asks for before anyone builds a
command that opens an agent's draft page and reports what is wrong with it.

## The rule, written before the first run

- **The bar.** The owner agreed it on 2026-12-22: of the 15 pages in the `check` group, at least 14
  load and at least 13 pass accessibility. In November's runs with a brief it was 11 to 12 and 10 to
  11, and a smaller gain could be chance.
- **The check has to earn it.** If the `brief` group reaches both numbers without the check, the
  trial gives no reason to build the command.
- **Which run decides.** Claude Sonnet 5.6 at medium effort, because the bar comes from Sonnet's
  November runs. If the cap leaves room, Claude Opus 5.6 runs too. It is reported, and does not
  decide.
- **The cap.** $15 for everything: pilot, sessions and reviews. The owner gave no number, so the
  session that ran the trial took what
  [the last test of this kind](published-files-grid.md) cost ($14.76). `run.mjs` starts no session
  that could pass it.

## The answer

**The `check` group reached the bar, but the check's report was never what fixed a page.** 15 of its 15
pages loaded and 15 passed accessibility. With the brief alone it was 14 and 11. But the first check of
every page came back clean. The pages were already right when it ran.

- **What made the difference came before the check.** The `check` agents wrote better first drafts. All
  that set them apart by then was the end of their prompt: it says that a check will report page
  errors, undefined elements and accessibility violations, that there will be a screenshot, and to fix
  what is wrong. Which part of that did it was not tested.
- **The screenshot helped, but not with the bar.** It showed two agents a fault that the report had
  missed. Without those two fixes the group would still have 15 and 15, and 12 complete pages, not 14.

So the rule allows building the command, and the trial cannot tell the command from its announcement. The
owner decides.

## Results

Each agent built one of three pages: a settings form, a toolbar with a menu and a confirmation, and a
project browser with a tree and tabs. The **brief** is the library's own documentation for the components
an agent names, printed by one command. The **check** opens the agent's page in a browser and reports page
errors, elements that were never defined and accessibility violations, with a screenshot.

15 pages in each group, 2026-12-22, Claude Sonnet 5.6 at medium effort. All 45 sessions wrote their
page and changed no other file.

| Group | Loads | Accessible | Complete | Passes all five checks | Median tokens | Median tool calls | Cost of the sessions |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `none`: told nothing | 13 | 11 | 12 | 9 | 353,096 | 13 | $3.25 |
| `brief`: told to run the brief first | 14 | 11 | 13 | 10 | 253,069 | 8 | $2.59 |
| `check`: the brief, then the check | 15 | 15 | 14 | 14 | 267,573 | 11 | $2.91 |

- **Loads** means no error, and no failed test of the page's own. The three pages that miss it did draw. Each
  failed a test that its own agent had written into it, and leaving that test out would have raised its
  score. Without the pages' own tests, all 45 load, so this column says little about the groups. The
  difference that counts is in accessibility.
- **Complete** means that everything the task asked for is there.
- **The other two of the five** are that a page uses only tags and attributes the library declares, and
  that a blind review finds no attribute used for something the library rules out. All 45 pages passed
  both.

The difference in accessibility between `brief` and `check` could still be chance (p = 0.10, Fisher's
exact test).

**The brief used 28% fewer tokens than being told nothing**, by the medians. The averages differ by 27%
(p is about 0.001, a permutation test). November's [12% to 16%](first-consumer.md) is not a like-for-like
comparison: that was Claude Sonnet 5.5, an older library, and
a brief that came from a server. The bar has the same limit. It was set from those runs, which two
component faults held down.

## Why the `check` pages passed

**All four accessibility failures in the `brief` group are the same one, on the project browser.**
`violet-empty-state` draws its heading as an `h3`. A page with an `h1` and nothing between skips a level,
which axe reports as `heading-order`.

The brief says so, and says what to do: "The heading attribute always renders as an h3 […] Where h3 does
not fit the outline, leave heading empty and put your own heading in the default slot." Four of the five
`brief` agents read that. Three made the mistake anyway, and the fourth escaped it only because its page
has no `h1`. The fifth never saw the advice, because its brief was cut short: it ran the brief together
with a command that failed, and Claude Code shortens the output of those.

All five `check` agents read the same advice, and all five had an `h2` in their first draft. Two followed
the advice, and three gave another part of the page a heading. None of the four `brief` agents had one
(p = 0.008, Fisher's exact test, on a comparison chosen after seeing the results).

**The screenshot found what the report could not.** All 15 agents read their screenshots. Four changed
the page because of one: two made it look better, and two saw that the chosen file was not highlighted
in the tree. That is a fault in the library: `violet-tree` ignores a `value` set in markup
([#5602](https://github.com/lushly-dev/afd/issues/5602)). Two pages in the `brief` group have the same
fault. It is why they are not complete, and one of them is the group's only page that does not load: its
agent had written a test for the selection, and had no way to run it. With the fault fixed, the `brief`
group would probably have had 15 pages that load and 15 complete.

## What this does not show

- **Whether the prompt alone would do it.** No group was told to mind errors and accessibility without
  being given the check. That is the next thing to test. 15 more sessions would cost about $3, or $6 with
  the blind review, which found nothing in these 45 pages.
- **What the report is worth to an agent that did not expect it.** 10 of the 30 pages in the other two
  groups fail to load or fail accessibility, and the check would have reported every one. The `check` pages
  gave it nothing to report. On correct pages with one thing broken in each, it did report a syntax error,
  a wrong import, an error while drawing, a console error, an undefined element and a skipped heading level.
- **What an agent does with `AGENTS.md`.** Plain `claude -p` did not load it when asked here, so `none` is
  an agent told nothing. It is not a T3 Code session, which has the file and its line about the brief. None
  of the 15 ran the brief on its own.
- **Independent scoring.** The check and the score open a page with the same Specimen call, so a clean
  check nearly guarantees both marks.

## How it was run

- **The old faults are gone.** November's results were swamped by two component faults, #1171 and
  #1172. Before the first run, a correct page for each task ([`correct/`](page-check/correct/)) passed
  every check, with the dialog open and the tabs drawn.
- **One old check was out of date.** `violet-select` is now a button named by its label and its choice,
  which `evaluate.mjs` did not count as a choice called "Role". It does now. The change can only add
  passes.
- **"Complete" is a little strict.** It wants the help text in the page from the start. Two pages that
  add it on request, one each in `none` and `check`, miss the mark only for that.
- **What the old scorer can miss, checked afterwards.** It never tests a page for accessibility once the
  page's own test has failed, and counts it as accessible. That was so for two pages, one each in `none` and
  `brief`. Both pass when their tests are left out, so the numbers stand. It would also pass a page that
  uses an element it never imported, and no page did. No page lost a mark to colour contrast, which a
  dialog that is still fading in could cause.
- **One page is not steady.** Each page was run five more times. One in `none` failed its own test in one of
  the five, and had passed when it was scored. Every other page gave the same result each time.
- **The cap was passed by $1.88.** The sessions cost $8.75 and the reviews $8.13, $16.88 in all. The
  runner held the sessions under the cap, but the review script has none, and what a review costs had
  been guessed, not measured. The planned run with Claude Opus 5.6 did not happen.
- **The pilot counts.** It was the first page of each group for the first task, with nothing changed
  afterwards but the name of the group `none`.

`node page-check/report.mjs page-check/results.json` prints every number in the table and the tests.
[`results.json`](page-check/results.json) has a row for each run. The pages and the sessions are not
committed. The commands are at the top of [`run.mjs`](page-check/run.mjs).
