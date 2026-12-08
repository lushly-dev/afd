---
"@lushly-dev/specimen": minor
---

`contract({ keepPackPass: true })` keeps a first pass for the pack in the bench, from the same story runs plus the pack's own captures of every other case, and `pack()` or `packCheck()` with `reusePass: true` takes it as pass 1 and runs only pass 2 and the remounts. The kept pass is reused only when it was taken on the build's bundle, configuration, schemas, cases and timeout; otherwise pass 1 runs, and the report's `firstPass` says why. Pass 2 still compares every case with the kept pass, so a case it shows differently stays `unstable`. On `violet-elements` (474 stories, a loaded Linux host) `test:stories` went from 870 s to 641 s, the pack check from 622 s to 371 s, with the same records (#3114). Both options are the library API's: the commands' exported schemas do not take them yet, since changing one needs a major release.
