---
"lushly-botcore": minor
---

### Added

- **Factory gateway Lushly `factory/security-review` check and reconciliation**: publish a separate `factory/security-review` check run on pushed `refs/heads/<branch>` heads for `securityReviewRepos` (default `lushly-dev/lushly`) when a valid passing review for the exact repository and branch (preserving `#4365` writer binding) includes exactly one explicit passing `lushly-security-auditor` lane, carrying only across proven clean merges of `main`, reconciling and revoking direct and carried heads on `review-record` replacement without another push, recovering pending reconciliations on restart, and blocking stale-green admission on `pr-merge` (#4981).
- **Restricted cell/reviewer instance binding and shared-plan quota reconciliation**: add `cell_env.build_instance_env`, fail-closed pre-launch instance/revision verification (`cell_instances.launch_restricted_child`, enforcing separate worker/reviewer roles and keeping Codex off `cell` workers), second-check instance verification on `cell-register`/`cell-attach`, and conservative shared-plan quota reconciliation across ordinary and restricted instances (`reconcile_shared_plans` and `T3Plans`) (#4012).
