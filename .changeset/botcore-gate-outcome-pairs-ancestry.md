---
"lushly-botcore": patch
---

### Fixed

- **Pairing local verify runs asks git twice a pass, not once per pair.** Pairing compares each verify run with every open failure streak of its check, and asked git about each pair separately, starting up to three processes each time. On a week of three machines' runs, that was about 52,000 questions, so a collection ran for more than an hour, longer than the hourly job's interval. Each pass now answers every pair from two git processes (`cat-file --batch-check` and one `rev-list --parents` walk). Where git can't give the history, each pair is asked once and the answer kept. On Hero's copy of the three machines' records, a pass took 189 seconds.
