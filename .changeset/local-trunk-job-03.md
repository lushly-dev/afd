---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` Local Trunk slow tier, culprit search and automatic revert** (lushly-dev/afd#3850). Runs the adapter's `validate` suite on batches after landing (with a single retry on failure), moves `refs/factory/green` and settles non-reverted landings via the gateway's `issue-close` and `issue-release` ports, binary-searches every landing in a twice-failing batch regardless of declared units (using optional `slow_step` with `{unit}` when configured), lands automatic reverts as their own change ahead of in-flight entries with `reverts`/`revertedBy`, emits counted `slow-check-failed` ejections with `logPath` under `slow/` while keeping the culprit's issue open and claimed, and exposes `greenLag` on `lane-status` plus `claim` and live issue `state` on `change-get`.
