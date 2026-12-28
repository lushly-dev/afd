# One recall, one set of forgotten records

- Date: 2026-12-27
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6210`

For [#6210](https://github.com/lushly-dev/afd/issues/6210), found in the review of
[#6194](https://github.com/lushly-dev/afd/pull/6194). An embedded recall reads the key file once
for its matches and again for its statistics. A forget that committed between the two left the
record in the results and out of the totals. The statistics are now read before any match is
opened, and the markers they read decide for the results too, both the hits and the count of
matches that do not open. The later read covers the earlier one: markers are never removed, and
the statistics read every record a match can be. The stored layout and the public API are unchanged.

The issue preferred one transaction over both reads if it cost no measurable time. It does cost
writers time: the key file uses a rollback journal, so a shared lock held through the statistics
scan makes every write and forget wait to commit its key.

Measured with a temporary test in a release build on Linux and tmpfs, with other work on the
machine, and synthetic records of which one in ten matched. Recall alone is 60 interleaved runs
per variant. The write and key rows are up to 40 one-entry operations per variant while two
threads recalled in a loop. Each cell is median / 95th percentile in ms.

| Records, operation | Before | One transaction | Statistics decide (chosen) |
| --- | ---: | ---: | ---: |
| 2,000, recall alone | 14.0 / 15.8 | 14.4 / 15.8 | 13.4 / 15.7 |
| 2,000, write during recalls | 20.7 / 34.2 | 37.0 / 44.4 | 22.2 / 34.1 |
| 2,000, key destroyed during recalls | 0.7 / 3.8 | 9.0 / 19.6 | 0.8 / 2.2 |
| 10,000, recall alone | 67.7 / 75.0 | 67.7 / 72.4 | 66.9 / 72.5 |
| 10,000, write during recalls | 95.1 / 165.8 | 181.5 / 283.0 | 101.8 / 175.5 |
| 10,000, key destroyed during recalls | 0.8 / 1.3 | 0.8 / 82.1 | 0.8 / 3.9 |

`a_forget_between_a_recalls_reads_leaves_the_record_out_of_results_and_totals` commits a forget of
40 matches, one of which does not open, between the two reads, and expects the page a recall after
the forget answers. While the totals count those records another hit leads, so the order shows
which totals ranked it. On 2026-12-27 it failed on the original order, failed again with only the
totals made to count the forgotten records, and passed with the change
(`cargo test --locked -p umbel-store-embedded --lib a_forget_between`).

Not changed: a recall near its ceiling of 50,000 matches reads the count of unsettled markers just
before its snapshot, so a forget in that instant can leave it short of matches instead of refused.
