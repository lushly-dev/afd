# Umbel store bug sweep: root key retirement, key-file incarnation, freeze order, check errors

- Date: 2026-12-04
- Area: phase 6, backends
- Branch: `t3/umbel-store-bug-sweep`
- Issues: [#3938](https://github.com/lushly-dev/afd/issues/3938),
  [#3936](https://github.com/lushly-dev/afd/issues/3936),
  [#3935](https://github.com/lushly-dev/afd/issues/3935),
  [#3934](https://github.com/lushly-dev/afd/issues/3934)

The step 7 and step 8 findings ledgers these issues point to were never posted, so each fix was
scoped from the code. What each one read as the defect is recorded below.

**Root key retirement (#3938).** Before destroying a root key that a rotation retired,
`store-postgres` checked that `umbel_keyring.state` and `umbel_keyring.long_lived_keys` did not
reference it. That check ran in a read transaction of its own, without the keyring root lock,
and the key service's `destroy` ran after that transaction ended. The crashed `root_alloc` path
already took the root lock and confirmed the handle was still pending. Now
`destroy_root_if_unreferenced` (`keyring/root_destroy.rs`) takes the root lock shared and holds
it across the check and the destruction. The check also confirms the handle is still in
`pending_key_destructions`. Every root rotation and every long-lived key write takes that lock
exclusively, so neither can commit a new reference between the check and the destruction. The
transaction turns off `idle_in_transaction_session_timeout` locally, since it sits idle during
`destroy` and the pool's session timeout (30 s by default), or a server, role or database one,
would release the lock early; PostgreSQL 17's
`transaction_timeout` is not covered, and no test sets such a timeout. A destruction that happened is reported
even if the read-only transaction then fails to commit. Both callers use it:
`store-root-rotate` after its commit, and `resume_pending_destructions`.

Which check the issue meant was settled by date. #3938 was filed at 2026-12-03T08:42Z, and
the other long-lived key retirement, `state_lookup_prev`'s, first landed at 13:57Z that day.
Before that, `main` deleted no long-lived key, and root destruction's `long_lived_keys`
reference check was the only retirement check involving long-lived keys.

**`keys_info` (#3936).** `SqliteMemoryStore::keys_info` crossed only a side-effect-free reader
gate. That gate held an existing `move.lock` during its probe and released it before the key
file was read, and it did not compare `memory.sqlite3` with the handle's bound incarnation.
After memory was removed and started again, an old handle read the new key file's metadata. It
now runs inside the pool's gated read, as every memory read does: under the shared `move.lock`
for the whole call, with the database's incarnation checked, so that old handle gets `Retired`.
The key file must also carry the database's store id, or the answer is `KeysMismatch`. With
neither file present the answer is still `KeysMissing`. A key file with no database is now
`KeysMismatch`, and one left before the store id was committed is `NotProvisioned`, as for any
memory read.

**Freeze order (#3935).** `EmbeddedSpaceAdmin::freeze` finished interrupted erasures before it
took `move.lock`, because the roll-forward is a memory write and takes the lock shared. A
writer could interrupt another erasure between the roll-forward and the freeze mark, and a
roll-forward that met a lock wait was skipped without a word. The roll-forward now runs after
`move.lock` (exclusive) and the connection turn. It uses `MemoryPool::write_move_locked`, which
skips the pool's own `move.lock`, and skips the side-effect-free frozen probe, which takes the
lock shared. Under the lock every error stops the freeze before anything is marked: `Busy`
when the key file or database is held, and `Frozen` when the space already carries a freeze mark.
A marker that stays unsettled because the WAL would not settle holds no row, as the removal has
committed.

**`check` errors (#3934).** `EmbeddedSpaceAdmin::check` turned any error from the documents
database's integrity, change log, index, access and revision reads into a failing finding that
said to restore from a backup. Memory passed only `Busy` through. From those reads and from
memory's check, a `Busy`, `Unavailable`, `Frozen` or `Retired` (`admin_check::not_a_finding`)
is now returned to the caller. Damage and unreadable files stay findings. The two checkpoints
still report a failure as a warning to retry, as they did. `store-check`, which calls it, gave
any error the `store.open` failure that says to restore from a backup. For those four errors it
still fails, so no caller reads a check that never ran as healthy, but its suggestion says to
retry, check the connection, finish the move, or check where the space now lives.

Verified on 2026-12-04 on Linux: `cargo test -p umbel-store-embedded --all-features`, the
`store-postgres` keyring tests on PostgreSQL 16, and clippy with `-D warnings`; `pnpm verify`
is recorded in the pull request. These new tests fail on the reviewed or `main` code:
- `keys_info_refuses_a_key_file_of_another_incarnation`: `main` reads the new key file.
- `a_freeze_that_cannot_finish_an_erasure_publishes_nothing`: the first reviewed state froze.
- The root-lock case added to
  `postgres_keyring_with_softhsm_root_rotation_generation_eviction_and_period_destruction`:
  `main` destroys the key while another session holds the root lock.

`freeze_finishes_an_interrupted_erasure_under_its_move_lock` passes on `main` too. It covers
the new locked path: a first version of the fix returned `Busy` there. #3934 is covered only by
unit tests of the classification and of `store-check`'s suggestion. No test could make step 1
meet a lock wait without the gate before it meeting the same wait.
