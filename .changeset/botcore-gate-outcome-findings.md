---
"lushly-botcore": minor
---

### Added

- **`gate-outcome-collect` reads review findings, proofs and local verify runs.** Its `reviews` source reads the findings block of each pull request merged in the window (`docs/operations/findings-block.md`, as `scripts/findings.mjs check-body` reads it), kept as first read after the merge: a later edit is marked and warned of and does not replace it. It also copies this machine's proof runs into the record, so other machines see them through the shared folder, and reads the state of each issue a deferred finding names. Its `runs` source reads this machine's `pnpm verify` runs (`scripts/verify-runs.mjs`). A pull request with no Review section is counted as unreviewed (lushly-dev/afd#3188).
- **`gate-outcome-report --by class` and `--by decision`.** By class gives each class of defect its findings, what the checks had done on the tree each was made on, the decisions, the proofs, and the escapes of that class, with what got through most first. A check added counts only with a recorded proof that failed as expected; a proof only the block cites is `claimed`. It can be narrowed by class (rows by area), area, check, decision or pull request, and lists the findings and escapes themselves, with earlier answers however old. By decision lists the decision files at the default branch's tip (`scripts/policy/gate-decisions/`), newest first, with their proofs and the findings and escapes that came after (lushly-dev/afd#3188).
- The generated local suites' steps that stand in for no workflow step are known checks, `local / <name>` (lushly-dev/afd#3188).
