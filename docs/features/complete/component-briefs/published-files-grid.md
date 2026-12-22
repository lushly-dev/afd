# Component Briefs: a harder screen, with a data grid

The [first test](published-files.md) asked whether a component's record helps an agent more than its
type file does. Its screen was too easy to say. This is the same test on a harder screen.

**The record helped as an addition to the type file. It could not replace it.** When agents read
both, 24 of 30 screens passed every check. With only the type files it was 8 of 30, and with only the
records none, because the data grid's record leaves out how to give the grid its columns and rows.

## What was measured

Each agent wrote the screen where a manager at a shop deals with the refunds that are waiting:
a `violet-data-grid` to sort, tick and edit, a `violet-confirm-dialog` before anything is approved,
and a `violet-combobox` to choose who takes a refund over. It replied once and could not run its page.

| Group | What an agent could read |
| --- | --- |
| `names` | The list of components, with one line about each |
| `types` | That list, and a component's type file, with the files beside it that it takes types from |
| `record` | That list, and a component's record, with the shared rules it names |
| `both` | That list, and both of those |

`both` is new. So are the files beside a type file: the grid's row and column types are in one, and
the first test would not have shown it. Everything came from the published package,
`@lushly-dev/violet-elements@0.2.0-preview.8`. The agents had no shell and no files.

A script opened each screen in Chromium and used it: sort every column, change an amount, try an
amount the shop refuses, approve two refunds, hand two over, and press both buttons with nothing
ticked. It scored 14 checks, listed in `CHECKS` in [`queue.mjs`](published-files/queue.mjs).
`measure.mjs try` runs them on a working screen, which passes all 14, and on 44 copies of it with one
thing broken in each ([`broken-queue.mjs`](published-files/broken-queue.mjs)). Each copy fails the
check it is there for.

`record` was expected to do worse than `types`: writing the checks had already shown that the data
grid's record does not mention `columns`. The open question was whether `both` would beat `types`.

## Results

15 runs of each model in each group, 2026-12-22:

| Model | Group | Average of 14 points | All 14 | Median tokens | Total cost |
| --- | --- | --- | --- | --- | --- |
| Claude Sonnet 5.6 | `names` | 1.07 | 0 of 15 | 53,213 | $1.32 |
| Claude Sonnet 5.6 | `types` | 13.53 | 8 of 15 | 74,742 | $2.81 |
| Claude Sonnet 5.6 | `record` | 3.07 | 0 of 15 | 219,484 | $4.76 |
| Claude Sonnet 5.6 | `both` | 14 | 15 of 15 | 114,885 | $5.10 |
| Claude Haiku 5.5 | `names` | 2.53 | 0 of 15 | 42,289 | $0.11 |
| Claude Haiku 5.5 | `types` | 11.13 | 0 of 15 | 77,778 | $0.19 |
| Claude Haiku 5.5 | `record` | 7.07 | 0 of 15 | 90,255 | $0.23 |
| Claude Haiku 5.5 | `both` | 12.93 | 9 of 15 | 80,576 | $0.24 |

The p-values are from a permutation test of the averages.

- **`both` against `types`:** `both` scores higher with each model (p = 0.007 with Sonnet and 0.006
  with Haiku).
- **`types` against `record`:** `types` scores higher with each model (p < 0.001 with Sonnet and 0.012
  with Haiku).
- **Tokens:** Sonnet used 54% more in `both` than in `types`, by the medians, and the averages differ
  too (p < 0.001). With Haiku the difference could be chance (p = 0.10). Sonnet used the most in
  `record`, where it also looked up the grid's own cell editors.

## What each file was missing

**The record does not say how to fill the grid.** It has no entry for `columns` or `rows`, so the
agents had to guess, and all 15 Sonnet screens carry a comment that says so. One reads: "The
violet-data-grid record lists attributes and event names, but not the shape of `columns` or `rows`".
All 15 guessed the columns right and left out that a row's values go under `data`. The grid drew the
right headers over six blank rows, so nothing on the screen said which refund a row was. In 14 of the
15 the tick box gave only the refund's id.

The script looks for a row by the customer's name, so on those 15 screens it also failed the checks on
the dialog and the combobox. Those parts did work. When the same two rows were ticked by their
position, every screen asked with the right number and sum, and approved and handed over with the
right ids. That would add 4 or 5 points, and leave Sonnet's `record` near 8 of 14.

Haiku filled no grid in `record` either. In 7 screens it put a table of its own inside the grid, and 4
of those passed every check but the one on that. The other 8 showed blank rows or stopped with an
error.

This is how Specimen builds every record: "a property with no attribute has no entry"
([pack format](../../../../foundations/specimen/docs/pack-format.md)). `columns` and `rows` are
properties that no attribute sets. The record lists what it knows to be missing under `gaps`, and
these are not there either
([#5596](https://github.com/lushly-dev/afd/issues/5596)).

**The type file does not say what the combobox's `value` is.** It is the text in the box, so after a
choice it is the person's name. The id is in `selectedOptionValue`. The record explains this and the type
file only lists both names. Without the record, 22 of 30 screens failed to hand a refund over: 9 sent
the name where the id belongs, and 13 looked for a person whose id was the name and found nobody. With
both files, all 30 worked. A change to `value` is planned
([#4980](https://github.com/lushly-dev/afd/issues/4980)).

**Two things about editing are missing or misleading**
([#5597](https://github.com/lushly-dev/afd/issues/5597)), and they account for 5 of the 6 screens that
missed a point in `both`:

- A cell opens for editing only when the grid has `focus-mode="cell"`. The type file does not say so,
  and the record's rule for `focus-mode` lists "edit mode" under what it is not for. Four Haiku screens
  did not set it, and three of them chose `row`.
- `serialize` is given what `render` returned, and neither file says so. One Haiku screen passed
  `"$310.00"` to `Number` there, and the grid showed NaN as every amount. Four more did the same in
  `types`.

The sixth lost keyboard focus after a hand-over.

## What this does not show

- **It is one screen and one library.** `both` beat `types` mostly on one fact, the combobox's
  `value`. Another screen could turn on a fact that neither file has, or that both do.
- **A script did the checking.** It does not judge how a screen looks or reads, and nobody used one
  with a screen reader. It pressed the buttons and typed with the keyboard, but it used the mouse to
  sort, tick, open a cell and answer the dialog.
- **It does not test the brief.** `components-brief` picks out part of a record. These agents read
  whole records.
- **An agent that can run its page might recover.** These could not.

## How the checks were settled

The checks were fixed before the counted runs, after a pilot of 16 screens that is not counted. The
pilot changed how a table that the screen puts inside the grid is scored: `drawn` fails it, and the
other checks then use it like any other.

Two reviewers then found mistakes in the checks, and the same 120 screens were scored again:

- The accessibility check passed screens that never got as far as opening the dialog.
- The script could not type in some of the tables that Haiku made itself.
- A screen could leave Item or Amount unsorted, or hand every refund to the first person, and pass.

That took away the accessibility point from 48 screens, and gave 7 of Haiku's screens the points they
had missed. All of these are in `names` and `record`. No score in `types` or `both` changed, and
neither did the number of screens that passed every check.

In 18 of Sonnet's runs, all in `names` and `record`, the agent tried to use a browser, three
times to look the package up on npm or unpkg. Every attempt was refused. The two lookups are the only
tools that answered.

## Run it

The commands are at the top of [`measure.mjs`](published-files/measure.mjs). The 120 runs took seven
minutes, 20 at a time, and cost $14.76. [`results-queue.json`](published-files/results-queue.json)
holds each run's score, lookups, tokens and cost. The 120 screens themselves are not committed.
