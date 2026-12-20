# Both importers refuse an unknown memory enum value

- Date: 2026-12-20
- Area: phase 6, backends
- Pull request: [#5464](https://github.com/lushly-dev/afd/pull/5464)

[#5441](https://github.com/lushly-dev/afd/issues/5441) came from review finding 14 of
[#5430](https://github.com/lushly-dev/afd/pull/5430). A live `memory` archive item's metadata carries `class`,
`sensitivity`, `authority` and, once the version is invalidated, `invReason`. Both importers stored these strings as
given, and both readers parse them against their enums and answer `Corrupt` for an unknown one. So an archive with
`"invReason": "bogus"` imported cleanly on both backends, and every later read of the record blamed the store for
damage that came from the archive.

A probe run before the change, with the rule off and each case collected rather than asserted, found no backend or
field answering `Invalid`. `invReason` was accepted on both backends and `authority` on embedded. Embedded refused
`class` and `sensitivity` as `Corrupt` during the import, and PostgreSQL refused `class`, `sensitivity` and `authority`
in its own export as `SealInvalid`, because the clear field no longer matched the authenticated mirror. All eight now
answer `Invalid`, so PostgreSQL's answer for those three fields changes from `SealInvalid` to `Invalid`: the rule runs
on each item as it streams, before any seal is opened.

`ArchiveItem::validate` (`store/src/archive/validate.rs`) now checks those four fields of a live memory item against
`MemoryClass::parse`, `Sensitivity::parse`, `Authority::parse` and `InvalidationReason::parse`, the functions both
readers use, and refuses an unknown value with `Invalid` ("memory metadata `<field>` `<value>` is invalid"). It is
one rule in `umbel-store` (D245), and both importers already call it on each item as it streams, before anything
commits, so a refusal leaves the target as it was. The importer files did not change. PostgreSQL's move-stream
import calls the same check, so a move stream carrying such a value is refused the same way; one move test's
fixture had `"authority": "direct"`, which no reader accepts, and now uses `person`.

What did not change: every value the enums accept still imports, in its exact spelling. An absent or non-string field
is left to each importer as before, so a missing `class`, `sensitivity` or `authority` is still the importer's own
"missing" refusal, and an absent or null `invReason` still reads as no invalidation. A tombstone's or destroyed
marker's metadata is not read back as a record and stays unchecked. The archive schema is unchanged: it leaves
`metadata` an open object. The conformance suite gets no new case, since that would change what a deployment
certifies against. Later version copies are still [#5424](https://github.com/lushly-dev/afd/issues/5424), and moving
the remaining rules into `umbel-store` is still [#4540](https://github.com/lushly-dev/afd/issues/4540).

Pins, run on 2026-12-20:

- `store/src/archive/validate.rs` unit tests: every value of each enum is accepted, each unknown value and a
  different case are refused with `Invalid`, absent, null and non-string fields pass to the importer, and tombstones
  and destroyed markers keep their metadata unchecked.
- `store-postgres/tests/it/archive_memory_enums.rs`: on both backends, each field set to a synthetic unknown value in
  the archive's last live record, after its documents, records, change log and graph, is refused with `Invalid`
  naming the field and the value. The target's export is unchanged, and the same target then takes the intact archive
  and exports it unchanged. Before the change, embedded accepted the `invReason` case.
- `store-postgres/tests/it/differential_archive.rs`: four seeded faults (`memory-unknown-inv-reason`,
  `memory-unknown-class`, `memory-unknown-sensitivity`, `memory-unknown-authority`) are settled refusals, so each
  alone must be `Invalid` on both backends with the rule's words. The default seeded run and the full one
  (`UMBEL_DIFFERENTIAL_FULL_ARCHIVE=1`, 2026-12-20) find no archive answered apart.
