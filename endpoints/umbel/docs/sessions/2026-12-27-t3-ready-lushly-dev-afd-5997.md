# Memory recall statistics without live keys

- Date: 2026-12-27
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5997`

For [#5997](https://github.com/lushly-dev/afd/issues/5997), the statistics step of an embedded
memory recall (`corpus` in `endpoints/umbel/store-embedded/src/memory/read.rs`) no longer loads
the key of every record the reader may read to learn which are forgotten. `keys::destroyed_among`
asks the key file for the destroyed markers among those ids, in one `SELECT` that returns no live
key. The keys of the records that match are still loaded, to open them. The key file's schema is
unchanged.

- **Settled markers count.** A database file put back from before a forget holds the forgotten
  rows again, beside markers that already settled, so the `unsettled` index cannot answer this.
- **The ids drive the read.** `WHERE key IS NULL` over the whole file is faster with no old
  markers and twice as slow as before with 50,000 of them, and markers are never removed.
- **A malformed key** (not a blob, or of the wrong length) now fails only the recalls that match
  its record; it used to fail every recall by a reader of that record. The step also no longer
  reads a marker's `kind`, so an unknown one there counts as forgotten instead of failing.

Measured on 5,000 synthetic records, 10 of them matching: release build on Linux, median of 200
recalls with the steps alternating in one process. Keys and queries were counted in a separate
run, so no counter is in the times. The queries leave out the one for pending markers.

| Per recall | Before | After | Whole-file scan, not used |
| --- | --- | --- | --- |
| Live keys loaded | 5,010 | 10 | 10 |
| Key file queries | 14 | 2 | 2 |
| Key step of the statistics | 7.47 ms | 2.23 ms | 0.29 ms |
| Whole recall | 16.60 ms | 11.07 ms | 9.10 ms |
| Key step, 50,000 old markers | 7.74 ms | 2.32 ms | 20.47 ms |
| Whole recall, 50,000 old markers | 16.99 ms | 11.23 ms | 33.20 ms |

Verification, 2026-12-27:
- `memory_keyfile::a_recall_loads_no_key_but_its_matches` failed before the change and passes
  after it.
- `memory_backup::records_forgotten_before_a_put_back_neither_match_nor_weigh_on_a_recall` was
  added first and passes before and after; it fails when the query reads unsettled markers alone.
- PostgreSQL recall has no such step and is untouched.
