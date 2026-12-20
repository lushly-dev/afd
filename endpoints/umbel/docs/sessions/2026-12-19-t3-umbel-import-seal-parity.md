# Both importers refuse a damaged sealed memory record

- Date: 2026-12-19
- Area: phase 6, backends
- Pull request: [#5430](https://github.com/lushly-dev/afd/pull/5430)

[#4735](https://github.com/lushly-dev/afd/issues/4735) was the archive-import differential's last `KNOWN` entry,
`memory-sealed-damaged`. PostgreSQL authenticated a live memory record's sealed bytes as it bound the key and
refused damage with `SealInvalid`. Embedded copied the bytes as given and found the damage only on read. The owner
decided on 2026-12-19
([recorded on the issue](https://github.com/lushly-dev/afd/issues/4735#issuecomment-7866070040)) that a damaged
sealed memory record refuses the whole import on both backends, with `SealInvalid`, and leaves the target unchanged.

Embedded now opens each staged live record before either of its databases commits
(`store-embedded/src/memory/import_seals.rs`, called from `archive/import.rs`). It opens only the sealed parts, the
body and each version's, under the D82 seal, and reads their plaintext by the rules in `umbel_store::memory::format`
that PostgreSQL shares (D245). It leaves the clear columns to the checks that already cover them, so it refuses
nothing PostgreSQL accepts for any reason but a seal. Keys come from the supplied bundle or the target's
`memory.keys`, whichever the import already uses. The check runs once the items have streamed and before the
archive-wide checks (coverage, the change logs, the key checks). That is where PostgreSQL has already authenticated
every record it can bind, so an archive with several faults gets the same kind of error from both backends. The first
full seeded run found three that did not when the check ran last. The check opens only records with a `keyfile`
descriptor and a live key, and none staged with AD v2 mirror metadata. Those are refused afterwards as before: a
record with no descriptor or no key by the D251 checks, an AD v2 record without a wrapped key by the wrapped-key
check, which names that cause. A record whose key is a destroyed marker is erased and not opened. Refusing returns
before either commit, so both transactions roll back and a bundle never becomes a `memory.keys` file. An empty
`sealed.version` is now read as no sealed part, as PostgreSQL reads it.

On PostgreSQL, a damaged `recordMirror` or `versionMirror` failed to open as `Corrupt`
("sealed blob authentication failed"). It now answers `SealInvalid` for the record at the four import sites
(`memory/archive_import.rs`, `memory/archive.rs`), as `open_archived_memory_v2` already did. Both importers check a
live item's body through one `umbel-store` helper, `archived_memory_body`: present, base64url and never empty
(`Invalid`). Embedded had no empty check before.

Nothing in the cryptography, the keys or the archive format changed. The `StoreAdmin::import` contract already
required a damaged stream to be refused without partial writes, and its error list now names `SealInvalid`. No
D-number was taken, since the decision is recorded on the issue.

What is left: an archive repeats a record's body, and on PostgreSQL its `recordMirror`, on every version, and both
importers read only the first version's copies. A byte-for-byte comparison of the later copies was tried and
dropped, because the host's cross-backend restore and move conversions reseal each version with a fresh nonce.
Authenticating every copy is [#5424](https://github.com/lushly-dev/afd/issues/5424).

Pins, run on 2026-12-19:

- `store-embedded/tests/it/import_seals.rs`: a record damaged late in a mixed archive, a damaged version part, and
  the bundle path, each damaged inside its ciphertext so the authentication tag fails. Each is refused with nothing
  written and the key file unchanged or not created, and the same target then takes the intact archive and exports
  it unchanged. A key file or bundle of another store still ends in `KeysMismatch`, and a damaged record with no
  descriptor in the coverage refusal. A record whose key is destroyed still imports and comes back erased, even with
  a differing later body copy, and an empty version part imports.
- `store-embedded/tests/it/admin_archive.rs`: an AD v2 record with a `keyfile` descriptor is refused by the
  wrapped-key check even when its key is supplied live.
- `store-postgres/tests/it/archive_seal_parity.rs`: a damaged body on both backends, and a damaged version,
  `recordMirror` and `versionMirror` on PostgreSQL. Each backend answers `SealInvalid` for the damaged record, its
  target's export and key status are unchanged, and the intact archive then round-trips.
- `differential_archive.rs`: `KNOWN` is empty, and the seeded run (default and `UMBEL_DIFFERENTIAL_FULL_ARCHIVE=1`)
  finds no archive answered apart.
- `store/src/archive.rs`: `archived_memory_body`'s unit test.
