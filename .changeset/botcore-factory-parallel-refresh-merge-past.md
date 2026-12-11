---
"lushly-botcore": patch
---

### Changed

- botcore-factory: validated entries behind the front of the merge lane no longer wait serially for `queue[0]` to finish before refreshing against a moved `main` or merging. The lane checks every validated entry against `main`, marks stale passes `mainMoved` and refreshes them in free slots (reusing their warm slot or Loam OS machine, skipping refreshes that an active merging entry's changes would invalidate again, counting refreshes toward `lane.maxBaseReruns`, and yielding to queued first validations past that limit). When nothing is in the merge step, the first validated, up-to-date entry in queue order moves to the head of the queue and merges past entries still queued, validating or waiting to refresh (`mergedPast` on `merged`), while merging stays serial and `revalidate_paths` changes wait behind any earlier entry that has spent its reruns (lushly-dev/afd#4817).
