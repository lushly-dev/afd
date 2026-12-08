# One commit for each Ideas capture

- Date: 2026-12-07
- Area: the records host and the Ideas plugin
- Pull requests: [#4653](https://github.com/lushly-dev/afd/pull/4653), on `t3/umbel-records-put-many` (the host),
  and [#4675](https://github.com/lushly-dev/afd/pull/4675), on `t3/umbel-ideas-capture-one-commit` (the plugin)

The owner answered the first question in [#4534](https://github.com/lushly-dev/afd/issues/4534) on 2026-12-07: cut the
number of commits each capture makes, and keep `synchronous = FULL`. Before this change, a capture of 64 new items made
128 puts, each in its own transaction. On an idle Linux machine a test around one such capture took 5.2 s of wall time,
and in a separate traced run of it, its syncs took about 3.9 s. The plugin
isolation gate keeps host and plugin changes in separate pull requests, so the work is split in two.

**The host (#4653).** `Cx::record_put_many` takes up to 256 declared puts. The host runs each put's checks as it does
for a single put, then sends the batch to `DocumentStore::put_declared_records`. The embedded backend writes the batch
in one transaction:

- Each item sees the items before it.
- A refused item rolls back to its own savepoint and is reported alone.
- A store failure leaves nothing written.

The trait's default and the SDK's default put one record at a time, so PostgreSQL and other hosts keep working
unchanged. The [records host specification](../plugins/ideas/host-records.spec.md#amendments-from-4534-several-puts-in-one-transaction)
records the design as M1 to M5. The conformance suite gained one case, for 251 in all. The store capability register
(#4619) names the new default as a convenience.

**The plugin.** `ideas-capture` now collects the records it writes and sends them in one `record_put_many`:

- the sightings' compare-and-set puts
- each new idea and its first wording

Each put still reports its own result. A sighting that lost its compare-and-set reads the idea again and retries by
compare-and-set. A replay's missing wording, those retries and any new wording's vector are still written apart from
the batch. The [Ideas specification](../plugins/ideas/spec.md#amendments-from-4534-one-commit-a-capture) records
the design as W-1 to W-4.

**Verified.** All checks ran on Hero (Windows):

- #4653: `pnpm verify --keep-going` passed at its first fold. After a later base sync, CI found the new default missing
  from the register. That is fixed, and the store tests were rerun.
- The plugin: the `umbel-plugin-ideas` tests, clippy with `-D warnings`, and the `umbel-first-party` ideas tests
  passed, and `pnpm verify --keep-going` passed but for one `umbel-store` test that fails on Windows on `main` too.

The time saved was not measured, since the sync cost depends on the disk.

**Left.**

- PostgreSQL keeps one transaction per put: an override is a follow-up in the records host specification.
- The owner's second #4534 question, keeping one read-only connection for meta reads, was approved on 2026-12-07 as
  the next pull request.
- `the_register_check_finds_what_it_exists_to_find` in `umbel-store` fails on Windows on `main`, because it compares a
  path written with `/`.
