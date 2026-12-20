# Both importers open every later copy of a memory record's sealed parts

- Date: 2026-12-19
- Area: phase 6, backends
- Pull request: [#5459](https://github.com/lushly-dev/afd/pull/5459)

An archive repeats a live memory record's `sealed.body`, and on PostgreSQL (AD v2) its `sealed.recordMirror`, on each
version. Both importers store the first version's copies and, until now, never read the others, so damage to a later
copy was accepted ([#5424](https://github.com/lushly-dev/afd/issues/5424), left by
[#5430](https://github.com/lushly-dev/afd/pull/5430)). The owner's decision on
[#4735](https://github.com/lushly-dev/afd/issues/4735) applies to them as it stands: a damaged copy refuses the whole
import with `SealInvalid`, before commit, and leaves the target unchanged.

A later copy has to open under the record's key. It does not have to equal the first copy, because a cross-backend
restore or a move reseals each version with a fresh nonce. Equal bytes are only a shortcut past opening it again.

- PostgreSQL (`store-postgres/src/memory/archive_copies.rs`) opens a differing copy at once when it holds the record's
  key. When the key arrives after the records, the copy waits in the pending version row's mirror, sealed under the
  epoch key, and is opened and removed as the key binds the record.
- Embedded (`store-embedded/src/memory/import_seals.rs`) keeps each differing body in a temporary table and opens it
  with the record's other sealed parts, before either database commits.
- A record whose key is destroyed is erased, and none of its copies is opened, as before.

Embedded cannot open a `recordMirror`. The record's key opens it, and at AD v2 that key arrives wrapped under an epoch
key, which embedded never holds. So D251 refuses a live record with a wrapped key with `EpochMissing`, damaged or
intact, as PostgreSQL does without the epoch. Its importer used to refuse a `recordMirror`
that differed between versions as `Invalid`; that comparison of bytes is gone, since an honest reseal differs. Versions
of one record at different AD versions are still refused. A PostgreSQL archive restored into embedded with its keyring
goes through `store-restore`, which opens every copy before the import.

Nothing in the cryptography, the keys, the key policy or the archive format changed, and no D-number was taken. A later
copy that opens but says something else than the first is still accepted: the first is stored, as before. Whether that
should be refused needs a contract decision, so it is a [follow-up](../STATUS.md#follow-ups-phase-6-backends).

Pins:

- `store-postgres/tests/it/archive_copy_parity.rs`: damaged and independently resealed later copies on both backends,
  at AD v1 and v2, with the key held while streaming and arriving after the records. Each refusal is `SealInvalid` with
  the target's export and key status unchanged, and the same target then takes the resealed archive. Destroyed keys and
  a missing epoch are covered there too. All four tests failed before the change.
- `store-embedded/tests/it/admin_archive.rs`: versions at different AD versions are refused, and a differing
  `recordMirror` gives `EpochMissing`, or restores erased when the key is destroyed.
- `tests/it/archive/pg.rs`: `store-restore` refuses a PostgreSQL archive with a damaged later `body` or `recordMirror`,
  naming `memory.jsonl`, into both backends, and both then take the intact archive.
