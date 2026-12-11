# The migrator's fixtures

Phase 7's first step collapses every shape the host reads in more than one version to one version
(the phase 7 specification's section 1, proposed in
[#4519](https://github.com/lushly-dev/afd/pull/4519); D213, D234, D259;
[#1931](https://github.com/lushly-dev/afd/issues/1931)). These are its fixtures: one frozen
input for each old version of each shape that collapses, and the workspace a released preview
wrote. They landed before the collapse, so the host that reads them all is the one that wrote
their `reads.json`.

**They are frozen.** A fixture is the bytes an old host or release left. Nothing regenerates one,
and the collapse must not edit one: the migrator's tests migrate a copy and compare what the
collapsed host reads with `reads.json`.

| Path | Holds | Made by |
| --- | --- | --- |
| `index.json` | Each collapsing shape's versions, the fixture holding each, and how it was made; the previews | `generate_fixtures` |
| `config/v1` to `config/v9` | A workspace whose `umbel.toml` is that configuration version's fullest schema example, with the keys that set it apart (versions 2 to 6 enable plugins) | `generate_fixtures` |
| `manifest/v1` to `manifest/v8` | That manifest version's schema example as `umbel-plugin.toml` | `generate_fixtures` |
| `shapes/workspace` | Space `main`: events of versions 0 to 4 with envelopes 0 to 3, D233's version 3 plugin event at access `["space"]`, a version 3 plugin event with no principal, an event confirmed with a declared login (envelope 4), proposals 1 to 4 (version 4 decided with a declared login), memory records 1 and 2 (one confirmed with a declared login: envelope 4), and the default consumer's cursor file | `generate_fixtures`: journal lines projected by this host, then the store |
| `shapes/cursors.json` | A cursor string of each version, as a client holds it: version 1 sealed under `shapes/workspace`'s cursor key for `human:local` | `generate_fixtures` |
| `wire/` | Principals 0 and 1, locators 1 and 2: on the wire only, never stored | Schema examples, checked against their schemas |
| `preview-0.1.0-preview.0` | The workspace `umbel-first-party 0.1.0-preview.0` wrote (ideas, an applied and a pending proposal, a cursor file), and that binary's own reads of it in `released-reads/` | `make-preview.sh`, with the released binary |

`<fixture>/reads.json` is what this host reads of a fixture: `tests/it/migrate_fixtures.rs`
holds each fixture to it, and `first-party/tests/it/migrate_preview.rs` holds the preview's,
since only that crate links the `ideas` and `knowledge` plugins it enables. The configuration
reads come from a copy without the `[plugins]` tables, which this test host cannot load;
`pluginsLeftOut` names them, and the migrator's tests compare those tables (sources, grants,
limits) by parsing the configuration before and after. Wire shapes have no `reads.json`: the host never stores them.

**Comparing after the collapse.** A migrated fixture's reads equal `reads.json` except where the
collapse changes them by design (D259), and nowhere else: each collapsed shape's own `version`
(an event's and its envelope's, a proposal's and its envelope's, a memory record's and its
envelope's, and the `envelopeVersion` a list reports), only to the number after its highest, and
a field a newer version added, only on an envelope or a version 1 proposal and only as the
value the collapse gives it (`null`, `[]`, or version 0's `["space"]` and `internal`).
`umbel::testkit::migrated::differences` holds the rule for both fixture tests; any other
`version`, value or extra key must read the same. The cursor strings are the exception: a client holds them, so the migrator
cannot rewrite them, and the collapsed host refuses both forms (`v0:` and `v1.`) with
`INVALID_CURSOR` and a suggestion that the cursor predates the upgrade (the specification's
section 1.6). The workspace's own cursors are migrated: version 0 cursor files become version 1
holding cursor version 2, and each event line's version 0 cursor becomes version 2 at the same
position (`v0:main:2` becomes `v2:main:2`). So a version 0
cursor inside the reads (`event-list`'s `cursor`, `acknowledged` and each event's `cursor`,
`space-list`'s `head`) may read as the version 2 cursor at the same position, and the reads ask
`after=v2:main:0` where `reads.json` recorded `v0:main:0`. The reads also leave out each backend's `certification`, which depends on the
build and the server. The reads already leave out what describes
the host rather than the workspace: `host`, `versions` and each plugin's `version`.

**What has collapsed.** The configuration (version 10) and the manifest (version 9), in the first
of the step's three pull requests (owner, 2026-12-09); events (version 5), provenance envelopes
(version 5), proposals (version 5) and memory records (version 3), with store traits 5, in the
second. `migrate_fixtures.rs` runs `umbel workspace migrate` on a copy of each `config/v<n>` and
of `shapes/workspace`, and `umbel plugin manifest-upgrade` on each `manifest/v<n>`;
`first-party/tests/it/migrate_preview.rs` migrates a copy of the preview. `config/v9` declares a
PostgreSQL space, which the migrator refuses (`workspace backup` copies embedded spaces only), so
its test checks that refusal and moves the copy's version line by hand to hold its reads.
Principals (version 2), cursors (version 2), cursor files (version 1; D234) and locators
(version 3) moved in the third, which completed the step: `migrate_fixtures.rs` fails if any shape
gains a second version. Principals and locators are wire-only, so their fixtures are the schema
examples (owner, 2026-12-09).

A migrated read may also hold a field its old version lacked: a version 0 event's `plugin`
(the one the gate stamped), `access` (`["space"]`, which version 0's missing access meant) and
`sensitivity` (`internal`), and the `null` or `[]` of every field a version before 5 lacked.
`hold_migrated` compares everything `reads.json` holds, `version` fields aside.

A workspace's `state/.gitignore` ignores everything under `state/`, so the preview's files were
added with `git add -f`; this folder's `.gitignore` keeps out what SQLite or a host leaves beside
them while reading.

## A new preview

Each preview released before the collapse gets a fixture (D234 F2). Download its Linux archive,
check it against `SHA256SUMS` and `gh attestation verify <archive> -R lushly-dev/afd`, run
`make-preview.sh <binary> preview-<version>`, add it to `index.json`'s `previews` and a test to
`migrate_preview.rs`, and `UMBEL_UPDATE_MIGRATE_READS=1` writes its `reads.json`.
