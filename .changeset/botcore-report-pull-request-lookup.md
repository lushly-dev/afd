---
"lushly-botcore": minor
---

### Added

- **`skill-usage-triggers`, `skill-usage-effect` and `gate-outcome-report` with `compare_ending_days_ago` find the pull request of a change whose commit subject has no number** (lushly-dev/afd#5553, lushly-dev/afd#5582). For such commits in the report's window that name no `Factory-session:`, they ask GitHub in batches and take only the pull request whose merge commit is that commit. Numbers found are kept on the machine and not asked for again. The new `without_number` (in a comparison, in each window's `coverage`) counts the changes found and, by reason, those not. Without `gh` or a network the reports still finish and warn how many changes stay unlinked.

### Changed

- **Managed hosts:** `skill_usage_triggers` and `skill_usage_effect`, and `gate_outcome_report` when it compares two periods, now declare the `service` and `artifact-write` effects beside `subprocess`. A host that gives any of these commands a policy of its own should add them there: its policy replaces this one, and the call is not refused without them.
