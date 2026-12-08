---
"lushly-botcore": minor
---

### Added

- **botcore-factory's lane asks a repository's `attribution` hook whose change broke a merge-queue final** (lushly-dev/afd#4362). When GitHub's queue removes the lane's entry with a failed check, an adapter that sets `attribution` (an argument list) has it run from the lane's review slot at the base with `--report <report.json> --logs <dir> --entries <entries.json>` appended: the flags and verdict of lushly's `scripts/merge-lane-attribution.mjs`, with the lane's own report (described in `lane_attribution.py`). The PRs it is handed are those ahead of the lane's entry in the group, as the lane read the queue while the entry waited. A culprit among them still queued at the head it was judged at is taken out of the queue through the gateway's `pr-dequeue`, which the lane route now serves, bound to that head, and told why in a comment, and the lane's entry is queued again once instead of being ejected; a second such final ejects it as `merge-failed`, which does not count toward `cells.maxEjections`. The lane's own pull request named, no one named, a pull request the hook was not given, or a hook that cannot run ejects it as `ci-failed` as before. Each run is a new `queue-attribution` record, and the record schema is now 8.
