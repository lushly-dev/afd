---
"lushly-botcore": minor
---

### Added

- **botcore-factory reports each suite that passed only on its single retry.** A `validate` command that retries a failed suite once can print `botcore-factory-flaky: {"step": "<suite>"}` last for each suite that passed only on that retry. The lane reads them from the job's whole log, records them as the `validated` record's `flaky` (and the attempt row, replaced on each validation), names them in the Verification section of the pull request it opens and in a comment on that pull request for each head they happened on. `lane-report` counts them as `flakyValidations`. A `botcore-factory-retries:` line before the retries makes the lane read failing tests and a full disk from the final attempts only, so a recovered suite is neither named in an ejection nor taken for the host running out of disk. A retry that hides a flake is never a silent pass. The run summary's fold is now version 2, so a stored summary is folded again from the records (#2997).
