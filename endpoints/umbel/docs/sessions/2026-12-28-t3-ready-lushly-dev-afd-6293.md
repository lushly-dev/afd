# Fewer repeated reads during moves, evaluation and restore

- Date: 2026-12-28
- Area: phase 6, backends
- Pull request: [by branch](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6293) on `t3/ready-lushly-dev-afd-6293`

In progress for [#6293](https://github.com/lushly-dev/afd/issues/6293). Embedded move checks
request only the content digest. Record evaluation batches probes by reader and exclusion and
checks each reader's access to a hit once per run. Restore checks share the merged journal.

On December 28, synthetic Cargo tests with `-p umbel --lib --features store-postgres` measured
median digest time of 155 to 74 ms for 256 records (nine pairs), evaluation time of 313 to
36 ms for 128 probes and restore time of 814 to 448 ms for three spaces and 10,000 journal
entries (seven runs each). The content digests, evaluation reports and restore reports matched.
The counting tests failed before the change and passed afterward. Independent review found no blockers. CI remains.
