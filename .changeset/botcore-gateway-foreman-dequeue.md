---
"lushly-botcore": minor
---

### Added

- **The factory gateway's foreman can take a pull request out of the merge queue** (#4047). The `foreman` route serves a new `pr-dequeue {repo, number, head}`: it turns auto-merge off and dequeues the pull request, as `pr-merge` with `cancel` does, and answers the same `state`, `autoMerge`, `changed`, `dequeued` and `mergeQueue`. Unlike that cancel it is bound to `head`: any other head is `HEAD_MOVED`, checked first and again before a second write, so a foreman stops the head it read with `pr-status` (GitHub's dequeue takes no head, so a push from outside the gateway between the check and the write can still be cancelled). It never merges, queues or enables auto-merge, and `pr-merge` stays off the foreman route. The journal keeps whether it dequeued, `gateway-audit` lists each call under its pull request, and it spends the foreman's write budget. A running gateway serves it once it is updated to this release's code.
