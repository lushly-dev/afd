---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` wakes the foreman on a flake.** A validation whose `validate` names a suite that passed only on its single retry (`botcore-factory-flaky:`) now opens a `flaky` lane event, passed or failed, with `steps` (the suites), the validated head in `detail` and `logPath`, so `lane-wait` and the webhook wake reach the foreman, not only the record, the pull request and the report. Only `event-resolve` answers it. `lane-report` adds `flakyRerunsPerMerge`: the suites those retries saved, one per suite per validation, over merges (null with none merged), from the `validated` records' `flaky`; the run summary keeps the count as `flakyReruns`. The records summary's fold is now version 3, so that cache is folded again from the records; a run that stopped before this change keeps the summary it stored then, which has no `flakyReruns`, so it reports `flakyRerunsPerMerge` as null and `--compare` gives no delta for it (#3313).
