---
"lushly-botcore": minor
---

### Changed

- Route `botcore-factory`'s GitHub issue, pull-request, verification and variable writes (`issue-claim`, `issue-release`, `issue-label`, `issue-set`, `issue-comment`, `issue-create`, `pr-open`, `verification-record`, `pr-merge`, `pr-revert`, `variable-set`) and branch/queue-ref pushes (`branch-push`) through the factory gateway client (`real_gateway.GatewayBridge`), reading via `claim-list`, `issue-get`, `comment-list` and `pr-status` where available, failing closed with `GATEWAY_UNAVAILABLE` (`retryable: true`) instead of falling back to `gh` or `git push`. Remaining `refs/factory/*` git pushes (`delete_queue_ref`, `handoff_git.py`) and Actions reruns (`github_rerun.py`) are tracked in #3467, #3608 and #3609.
- Export public `botcore.host_client.resolve_remote_client`.
- Extend the factory gateway's `issue-set` with optional `assignees` (supporting `@me`), allow `issue-comment` on pull requests (returning `/pull/` URLs so `gateway-audit --pr` indexes them), add `base` to `pr-open`, add `enqueue_only` to `pr-merge` (never enabling auto-merge when checks are pending), add optional `expected_head` lease support to `/lane` and `/owner` `branch-push` for gateway-owned folded repair pushes (refusing missing/moved refs with `HEAD_MOVED`), exclude consumed uploads from `MAX_LIVE_UPLOADS`, include `createdAt` / `base` / `mergeQueue.groupHead` / `mergeQueue.removed.commit` in `GitHubApp` shapes, and sort newly queued check runs with `started_at: None` after older completed runs.
