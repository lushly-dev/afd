# Umbel keyring: the replay window and the first root key's intent

- Date: 2026-12-04
- Area: phase 6, backends
- Branch: `t3/umbel-keyring-replay-window`
- Issues: [#3939](https://github.com/lushly-dev/afd/issues/3939),
  [#3940](https://github.com/lushly-dev/afd/issues/3940)

**A replayed destroy waits out the recovery window (#3939).** When `umbel_meta.epochs` said an
epoch was `destroyed` and the keyring still held it, `reconcile_keyring_epochs_from_meta` (and
its `@state` mirror) destroyed the key at once, on any reopen or rotation step. It now takes a
cutoff: the keyring entry is destroyed only once the keyring's own `retired_at` is at or before
`now - window`; before then the replay is skipped, and an entry the keyring did not yet hold as
retired is marked retired at replay time. The content side's timestamps are never used. Only the
maintenance cycle and `store-rekey` know `recovery_days`, so they pass the cutoff; reopen, a
rotation step and an explicit destroy pass none and defer. The owner decided on 2026-12-04 that
a replay waits even after a confirmed `destroyBefore`, so `store-rekey` passes the window, not
the explicit cutoff. `verified_due_retired_epochs_on` now skips an epoch the content side marks
`destroyed`, as `list_retired_before` already did, so a deferred entry is never reported as a
retired epoch missing its meta row.

**The first root key's durable intent (#3940).** `ensure_root_key` created the root key in the
key service before inserting `umbel_keyring.state`, so a crash between them left a key no row
named. It now commits a `root_alloc` row (`destroyed_at = -1`) under the label's allocation lock,
creates the key, and publishes `state` and deletes the row in one transaction, as
`rotate_root_key` does. The runtime role has no write on `pending_key_destructions` and no
longer has `INSERT` on `state`, so two new `SECURITY DEFINER` functions,
`root_bootstrap_intent` and `root_bootstrap_publish`, do it, and only while `state` has no row.
`root_bootstrap_intent` makes the random label in SQL and takes its allocation lock (the same
key `alloc_intent_lock_key` derives) before it commits: a label the caller chose could name
another keyring's root on a shared key-service token, which a later cleanup would destroy.
They take the root lock after the allocation lock, the order `destroy_root_alloc_if_unheld`
uses. After a failure past `ks.create` the row stays and the key is cleaned up best effort
through `destroy_root_alloc_if_unheld`, which destroys it only while the row is still pending
and no row names the key, so a publish whose commit landed is never undone. The schema version
stays 3: the migration re-creates functions on every run, an already bootstrapped keyring never
calls them, and a never-bootstrapped keyring migrated by an older binary fails closed with a
message to run `store-init`.

Review fixes. Retiring an entry the keyring holds as current now stamps a fresh `retired_at` in
both keyrings instead of keeping a stale one, so an old timestamp cannot end the window early;
an entry already retired keeps its first. The tests now start from a stale timestamp. A confirmed
`store-rekey --destroy-before` reports `destructionCompleted: false` while it still holds a key
it was asked to destroy or one the content side counts destroyed, decided by epoch rather than
by comparing timestamps (`rotation_meta.rs`, shared by the space and `@state` paths). The
host test `keyring_ops` step 4b now expects the deferred replay and ages the keyring entry before
`store-rekey` destroys it; it needs SoftHSM, so it did not run here.

Verified on 2026-12-04 on Linux with PostgreSQL 16.15: the new tests in
`erasure_horizon_recovery` (three space variants and the `@state` twin), `root_bootstrap`
(eight) and `keyring::files_retiring_a_current_entry_stamps_a_fresh_retired_at` pass, as do the
updated `rekey_reports_replayed_destructions…` and `rotation_rewraps_index_and_memory_tables…`.
The first fixes' tests failed on `main`'s code, and each review finding's check was shown failing
on the tree its reviewer read with `scripts/findings.mjs prove`.
