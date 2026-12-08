---
"lushly-botcore": minor
---

### Added

- **A disk reclaim receipt says what started the run and the space before it** (#4535). Each receipt, dry run and apply, now carries `trigger` (`scheduled` for the hourly job's daily run, `low` when the job saw a volume newly below its threshold, or one still below it lose another gigabyte, `forced` for `disk-run --force`, `manual` for `disk-reclaim` called directly), `low_before` (the volumes below their thresholds when the run started), and `free_before` and `volumes_before` in the same shapes as `free_after` and `volumes_after`. `disk-status`'s `last_apply` carries `trigger` as well. A reader no longer has to match `logs/job.log` to receipts by time or work out the space before a run as free-after minus reclaimed. Receipts and status written before this lack the fields; readers treat them as optional.
