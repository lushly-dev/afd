# Component Briefs: only what the package publishes

A test of one question: does a component's record help an agent more than the component's type file
does? In the [earlier tests](first-consumer.md) the agents worked inside this repository and could
also read the components' source, so those tests could not answer it.

**On this screen the automated checks found no difference the record made, and it cost more to
read.** Agents that saw only the list of component names scored as well as agents that read the types
or the records.

A [harder screen, with a data grid](published-files-grid.md), was tested the next day. There the record
did help, beside the type file.

## What was measured

Each agent wrote one screen: Dana's refund, from [`packages/examples/shop`](../../../../packages/examples/shop/README.md),
as a JavaScript module made of `violet-*` components. It replied once and could not run its page.
Every agent could list the components, with one line about each. The three groups differed in what
else they could look up:

| Group | What an agent could also read |
| --- | --- |
| `names` | Nothing |
| `types` | A component's type file, `violet-<name>.d.ts` |
| `record` | A component's record, with the shared rules it names |

All of it came from the published package, `@lushly-dev/violet-elements@0.2.0-preview.8`. The agents
had no shell and no files. In the session logs, `component-list` and `component-read` are the only
tools they called.

A script then opened each screen in Chromium and used it with the keyboard: refund with nothing
chosen, choose the less likely pair, refund it, cancel. It scored ten checks, listed in `CHECKS` in
[`refund.mjs`](published-files/refund.mjs). `measure.mjs try` runs them on afd.dev's own refund
screen, which passes all ten, and on 24 copies of it with one thing broken in each
([`broken.mjs`](published-files/broken.mjs)). Each copy fails the check it is there for.

The ten checks were fixed before the counted runs. A review afterwards found that several could be
fooled: a screen that called the likelier pair less likely, or whose Refund button Tab could not reach,
still scored 10. How they measure was made stricter, and the same 90 screens were scored again. Two
Haiku scores fell, one in `names` and one in `types`. A second review found more ways to fool them, such
as a price of $1,240, or an error that says "You have already chosen one". Those were closed too, and no
score changed. The scores below are the new ones.

## Results

15 runs of each model in each group, 2026-12-21:

| Model | Group | Average of 10 points | All ten | Median tokens | Total cost |
| --- | --- | --- | --- | --- | --- |
| Claude Sonnet 5.6 | `names` | 9.93 | 14 of 15 | 34,866 | $1.20 |
| Claude Sonnet 5.6 | `types` | 10 | 15 of 15 | 60,051 | $1.94 |
| Claude Sonnet 5.6 | `record` | 10 | 15 of 15 | 86,589 | $3.43 |
| Claude Haiku 5.5 | `names` | 9.47 | 12 of 15 | 43,019 | $0.12 |
| Claude Haiku 5.5 | `types` | 9.2 | 7 of 15 | 67,515 | $0.16 |
| Claude Haiku 5.5 | `record` | 9.73 | 11 of 15 | 86,391 | $0.22 |

- **Points:** no two groups differ by more than chance allows (every p is 0.17 or higher, from a
  permutation test of the averages).
- **Tokens:** the record costs more than the type file with both models: 44% more with Sonnet and 28%
  more with Haiku, by the medians (p < 0.001). The agents looked up ten components. A record with its
  shared rules is 4.3 to 8.9 times as long as the type file: 8,812 characters to 2,029 for
  `violet-alert` at one end, and 7,514 to 845 for `violet-spinner` at the other.
- **What went wrong:** Haiku lost keyboard focus when a button was replaced, in 13 of 45 screens. In
  two more it put `tabindex="-1"` on the radio group, and Tab then skips every choice in it. One
  Sonnet screen in `names` used an attribute that does not exist (`variant` on `violet-button`).

## What this does not show

- **The screen was too easy to tell the groups apart.** It is a few radio buttons, a button and a
  notice, and Sonnet got nearly every point with the names alone. The
  [harder screen](published-files-grid.md) does tell them apart.
- **It is one screen and one library.** The records are Violet Elements', written by Specimen.
- **A script did the checking.** It does not judge how a screen looks or reads, and nobody used one
  with a screen reader.
- **It does not test the brief.** `components-brief` picks out part of a record. These agents read
  whole records.

## Runs that were not counted

A first batch of 90 runs gave the agents a shell meant for one command. This computer's Claude Code
settings allowed any command, and some agents opened the repository's folders and ran their code, so
that batch was dropped. Its scores were also close to the top in every group. The checks did not
change between the two batches.

## Run it

The commands are at the top of [`measure.mjs`](published-files/measure.mjs). `run` needs the `claude`
CLI, signed in. The 90 runs took about ten minutes, 18 at a time.
[`results.json`](published-files/results.json) holds each run's score, lookups, tokens and cost. The
90 screens themselves are not committed.
