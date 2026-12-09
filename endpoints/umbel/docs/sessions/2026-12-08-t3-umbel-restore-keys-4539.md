# A restore refuses memory it cannot open (review row 26)

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4759](https://github.com/lushly-dev/afd/pull/4759), on `t3/umbel-restore-keys-4539`

Section 4 row 26 of the [store backends review](../review-store-backends-2026-12-06.md) asked what a restore should
do with a live memory record whose keys are missing. The owner chose on 2026-12-08 that it fails closed
([D251](../decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)). Both cases are one rule in
`umbel-store`, `MemoryKeyCoverage` (`store/src/archive/coverage.rs`), that both importers and the host call (D245):

- Case (a): `StoreAdmin::import` now refuses, on both backends, a live memory record with no key descriptor, as
  `store-restore` already did, in the same words (`Invalid`: "live memory record `<id>` has no descriptor in
  memory-keys.jsonl"). A descriptor for a record that is not live, or one record named twice, is refused too.
- Case (b): both stores now refuse a descriptor without its key material instead of importing the record
  unreadable. Embedded answers `KeysMissing` with no `memory.keys` and no key bundle, `KeyAbsent` when they hold no
  entry for the record, and `EpochMissing` for any `Wrapped` descriptor, since it has no keyring. PostgreSQL answers
  `KeyAbsent` for a `Keyfile` descriptor with no provided key and `EpochMissing` when the epoch is missing,
  destroyed or does not unwrap. A D83 destroyed marker counts as key material: that record restores erased.

The host follows. `store-restore` refuses with `MEMORY_KEYS_MISSING`, `MEMORY_KEY_ABSENT` or
`KEYRING_EPOCH_MISSING` (naming the epochs in `details.epochs`), each with a suggestion that names `keys=`, before
anything is written, documents included. The restore-time bind into a non-empty PostgreSQL space and
`PgSpaceAdmin::bind_pending_memory_keys` are gone (`store-postgres/src/memory/archive_bind.rs` is deleted), and the
result no longer carries `unreadableMemory`, `missingEpochs`, `keysBound` or `keysErased`. A physical
(`store-backup.v1`) or workspace restore whose backup holds memory is refused before any file is placed unless the
space's `memory.keys` is in place; the workspace restore checks the whole manifest first. The conformance hook
`Hooks::carry_keys` now runs before the import, on an empty target that is then reopened.

Accepted with the decision and written into the phase 6 specification (section 6.2, amended in place, and a new
"Amendments from #4539 row 26"): no option restores the documents while dropping memory, and an archive that needs
two key sources (keyfile records and keyring epochs the target does not hold, or both kinds into embedded) is
refused, since `store-restore` takes one `keys=`.

The pending-row code is now reached only from the `testkit` import `PgSpaceAdmin::import_allowing_pending`, which
19 PostgreSQL tests in `memory_lookup.rs` now use to seed pending rows. Removing that code is
[#4734](https://github.com/lushly-dev/afd/issues/4734). With each import given its keys, the archive-import differential met a difference the
review does not list: PostgreSQL authenticates a live record's sealed bytes as it binds the key and refuses damage
(`SealInvalid`), while embedded copies them as given. It is the differential's one `KNOWN` entry,
`memory-sealed-damaged`, filed as [#4735](https://github.com/lushly-dev/afd/issues/4735) for the owner.

New pins: `store-embedded/tests/it/import_keys.rs` and `store-postgres/tests/it/import_keys.rs` (one test per case
per backend, plus a keyed import that still restores everything), the differential's row 26(a) entry, and on the
host the exact message for case (a) in `tests/it/archive/edge.rs`, a keyless embedded restore that writes nothing,
and the physical and workspace refusals in `tests/it/store_commands.rs`. With its check taken out for one run, each
store and host pin failed while the pins of the other checks passed; the checks are back. The differential's entry
was not run that way.

On 2026-12-08, on shadow-3: `cargo clippy --all-targets -D warnings` was clean for the three store crates, for
`umbel` and for `umbel-first-party` (both with `store-postgres`). `cargo test -p umbel-store -p umbel-store-embedded`
passed (137 and 425 tests). In `umbel-store-postgres`'s `it`, 301 of 302 passed; the one failure,
`migrate::head_row_serialises_concurrent_writers_and_enforces_freeze_and_retire` (`Busy` while the host suite ran
beside it), passed alone. `umbel`'s library tests passed (554), and its `it` tests under `archive::`,
`store_commands`, `moves::` and `workspace` passed (174), as did those under `doctor_stores`, `journal_lifecycle`
and `certify` (33). The `umbel-first-party` exit tests, whose
`moves_and_archive.rs` lost two `unreadableMemory` assertions, were built by clippy but not run.
