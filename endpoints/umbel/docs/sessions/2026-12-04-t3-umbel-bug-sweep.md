# Umbel bug sweep: retire's lock order, stale keyring temporaries, a statement count

- Date: 2026-12-04
- Area: phase 6, backends
- Branch: `t3/umbel-bug-sweep`
- Issues: [#3958](https://github.com/lushly-dev/afd/issues/3958),
  [#3982](https://github.com/lushly-dev/afd/issues/3982),
  [#3993](https://github.com/lushly-dev/afd/issues/3993);
  checked [#1175](https://github.com/lushly-dev/afd/issues/1175) (left open);
  diagnosed [#4022](https://github.com/lushly-dev/afd/issues/4022) (left open)

**Retire's lock order (#3958).** With a snapshot or index session of its own process open, the
embedded `StoreAdmin::retire` took its `ConnectionLimit` turn, published `retiring` and only
then waited for `handle.lock`. It now gives the turn back, closes those handles and takes the
lock before a new turn and before anything is published, so the order is `move.lock`,
`handle.lock`, the turn, SQLite on every path, and a retire that cannot take the lock answers
`Busy` with the space unmarked. The record is checked as the transition gate checks it before
any handle is closed, so a retire refused for its record leaves a live index writer its batch.
Two things behave differently and are meant to: a retire that times out on `handle.lock` has
closed this process's snapshots and index writer (before, it had also marked the space
`retiring`), and rolling a `retiring` or `aborted` space forward closes them before the binding
check where it closed them after. A retire called from inside another turn of the same thread
keeps that outer turn through the wait, as every nested call does.

**Stale keyring temporaries (#3982).** A publication in the file keyring writes
`.<leaf>.tmp-<16 hex>`, links or renames it into place and unlinks it; a process killed between
those steps left key bytes under the temporary name. Opening the keyring now removes them under
the keyring lock, in the root (`state.json`), `long_lived/` (a long-lived key's file name) and
each epoch directory (`epoch-<n>.key`), and nothing of another name or kind. A temporary file
with no other name is overwritten first; one already linked to a published key is only
unlinked, so the key keeps its bytes. A FIFO, a link or a directory under such a name is left
and never waited on. What cannot be removed is counted and logged as a warning, and the keyring
still opens.

**The statement count (#3993).** Four tests in `store-postgres`'s `memory_lookup.rs` turned
`log_statement` on after their pool was open, so a pooled backend could run the first counted
statement before it applied the reload; a merge-group run on PostgreSQL 19 counted 0 of 1
partition loads. `setup_logged_memory_space` turns it on, and waits until a new connection
starts with it, before the pool exists. The asserted counts are unchanged.

**#1175.** The 15 most recent failed `umbel.yml` runs, to 2026-12-04, hold no `discover
response` or `handshake failed` line, so there is still no recurrence with `ChildWatch`
diagnostics and the issue stays open.

**#4022.** Read, not fixed. `ideas-capture` asks one `record_match` of up to 64 texts. The part
of it that grows with the store is the query direction, which scores every gathered candidate
(`Scope::held`), up to 20,000 a text: the 100,000-record figures in the host records
specification put it at 10.2 s of 12.5 s for 821,990 candidates. TaPaCo's common words reach
that bound for most texts near 24,000 ideas, which is where the call passes the host's 25 s
deadline. The diagnosis is on the issue.

Verified on 2026-12-04 on Windows: the three new retire tests pass, and two of them
(`a_retire_that_cannot_take_the_handle_lock_publishes_nothing`,
`a_retire_waiting_for_the_handle_lock_holds_no_connection_turn`) fail on `main`'s `admin.rs`;
the third fails on the first reviewed state. The sweep's three portable tests pass. The embedded
store's `it` suite has four failures that are `main`'s on Windows and do not touch this change:
`d240_crash_at_every_step…`, `retained_snapshot_authenticates_moved_json…`,
`sqlite_write_freeze_prepare_clean_close…` and `checkpoint_truncates…`; so is
`record_backup_verified_rejects_long_lived_byte_drift…` in the keyring. The PostgreSQL tests and
the sweep's three Unix-only tests did not run here: this machine has no PostgreSQL binaries.
