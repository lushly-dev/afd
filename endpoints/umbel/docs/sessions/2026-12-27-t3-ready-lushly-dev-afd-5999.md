# Skip empty memory cleanup transactions

- Date: 2026-12-27
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-5999`

For [#5999](https://github.com/lushly-dev/afd/issues/5999), after
[#5997](https://github.com/lushly-dev/afd/issues/5997), both stores check for work before
taking either cleanup's write lock. The checks use the same conditions as the locked operations.
PostgreSQL checks the authenticated head in a read-only erase transaction so row security exposes
all candidates. SQLite checks writability before roll-forward even when no memory file exists.
A busy or unprovisioned SQLite probe leaves the write to report its own outcome.

Due cleanup still selects again under lock and commits before the batch. A sweep still removes
old receipts and SQLite still checkpoints even with no records to purge. The scan cost remains.

Measured on Linux with the two `no_cleanup_write_transactions_when_nothing_is_due` tests,
using synthetic one-entry writes at the store boundary of `memory-remember`. Each test provisions
one record, writes 100 more, adds a live erase request, then writes another 100. The SQLite
counter covers the two cleanup transactions and the batch in `memory.sqlite3`. Separate key
file commits are unchanged. PostgreSQL 16 logged the space's `head` locks with `FOR UPDATE`.

| Median of three paired test-profile runs on tmpfs | Before | After |
| --- | ---: | ---: |
| Write transactions per 100 writes, either store and either batch | 300 | 100 |
| SQLite ms/write, no requests | 2.41 | 2.18 |
| SQLite ms/write, live request | 2.26 | 2.63 |
| SQLite ms to Busy, lock held throughout, 200 ms timeout | 607 | 203 |
| PostgreSQL ms/write, no requests | 69.40 | 71.29 |
| PostgreSQL ms/write, live request | 121.66 | 124.90 |

PostgreSQL took fewer write locks without a measured latency improvement. SQLite avoided two
lock waits. Both count assertions failed on the original implementation and passed after the fix.
The `write_cleanup_` tests passed on both stores and failed when each store in turn was made to
report nothing due. They cover competing writes, expiry and invalidation, erase state, and an
insert rolled back on a reused id. The frozen document-only space test passed before and after.
