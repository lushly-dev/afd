# Both importers refuse a malformed memory agent as `Invalid`

- Date: 2026-12-20
- Area: phase 6, backends
- Pull request: [#5479](https://github.com/lushly-dev/afd/pull/5479)

[#5450](https://github.com/lushly-dev/afd/issues/5450) came from the review of
[#5464](https://github.com/lushly-dev/afd/pull/5464). A live `memory` archive item's metadata carries `agent`, null or
an `Actor`, and the two backends answered a malformed one differently.

A probe run before the change corrected the issue, which expected embedded to import it. With `agent` as
`{"kind": "nobody"}`, as an object with no `kind`, as one with an unknown field and as a bare string:

- on a record's first version, embedded refused the archive during the import, but as `Corrupt` ("a stored memory agent
  is unreadable"), and PostgreSQL refused it as `Invalid` ("memory agent: ..."). Both left the target unchanged;
- on a later version (probed with `{"kind": "nobody"}`), both backends accepted the archive. Each importer reads `agent`
  from a record's first version only, so the malformed value was dropped.

`ArchiveItem::validate` (`store/src/archive/validate.rs`) now parses a live memory item's non-null `agent` as an
`Actor`, the type both readers use, and refuses one that does not parse with `Invalid`, in the words PostgreSQL already
used. It is one rule in `umbel-store` (D245), beside #5441's enum rule and after it, so an item with both faults still
gets the enum refusal. Both importers and PostgreSQL's move-stream import already call it on each item before anything
commits. The importer files did not change, and moving their remaining rules is still
[#4540](https://github.com/lushly-dev/afd/issues/4540).

What did not change: every `Actor` still imports, and so does a null or absent `agent`. A tombstone's or destroyed
marker's metadata stays unchecked. The `memory-change` item's own `agent`, a string, keeps its rule. The archive schema
and the conformance suite are unchanged.

Pins, run on 2026-12-20:

- `store/src/archive/validate.rs` unit tests: an `Actor`, null and absent pass, each malformed value is `Invalid` on a
  live item, and tombstones and destroyed markers pass.
- `store-postgres/tests/it/archive_memory_agent.rs`: on both backends, a malformed agent late in the archive, on a
  record's first version and on a later one, is refused with `Invalid` and leaves the target's export
  unchanged. The same target then takes the valid archive, one agent absent, and exports it whole.
- `store-postgres/tests/it/differential_archive.rs`: the seeded fault `memory-agent-malformed` is a settled refusal, so
  it must be `Invalid` on both backends. Before the change it failed on embedded's `Corrupt`.
