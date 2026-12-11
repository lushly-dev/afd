# One cursor, locator and principal version: phase 7 step 1, pull request 3 of 3

- Date: 2026-12-10
- Area: every other area
- Issue: [#1931](https://github.com/lushly-dev/afd/issues/1931)

**Owner decisions recorded here** (relayed through Focus on 2026-12-09, with section 1 of the
phase 7 specification, proposed in [#4519](https://github.com/lushly-dev/afd/pull/4519)):

1. Cursors and locators keep both forms under new prefixes; `Presenter::of` decides who gets which,
   unchanged.
2. Item 6: an old cursor string a client holds is refused with `INVALID_CURSOR`, with a suggestion
   that it predates the upgrade and to list again without one. It is not translated.
3. The host's cursor files are migrated.
4. Principals and locators are wire-only; their fixtures are the schema examples.

5. `cursor-file` takes version 1 (`cursor-file.v1.json`) for cursor version 2's plain form rather
   than changing version 0 in place (owner, 2026-12-10; D234: version 0 shipped in the preview, so
   its schema stays frozen and the migrator moves version 0 cursor files to version 1).

**What collapsed** (D259: each takes the number after its highest version):

| Shape | Was | Now |
| --- | --- | --- |
| Principal | 0 and 1 | 2 (`principal.v2.json`) |
| Cursor | 0 (`v0:<space>:<seq>`) and 1 (`v1.<token>`) | 2 (`cursor.v2.json`): `v2:<space>:<seq>` or `v2.<token>` |
| Cursor file | 0 (`cursor-file.v0.json`, holding `v0:`) | 1 (`cursor-file.v1.json`, holding `v2:`) |
| Locator | 1 and 2 | 3 (`locator.v3.json`): `indexVersion` holds a number or a sealed `r1.` revision |

With this, step 1's collapse is complete: every shape in `SCHEMA_SURFACES` has one version, and
`every_shape_has_one_version_and_each_retired_one_a_fixture` in `migrate_fixtures.rs` fails if one
gains a second. `architecture.json`'s surfaces are regenerated (`principal-2`, `cursor-2`,
`cursor-file-1`, `locator-3` in place of the seven old entries).

**Cursors.** The plain form is `v2:<space>:<seq>`; the sealed form is `v2.` and the same
XChaCha20-Poly1305 SIV token under `state/keys/cursor.key`, but its associated data now binds the
kind `cursor/2` where it bound `cursor`. So a version 1 token with its prefix changed to `v2.` does
not open, and an old sealed cursor cannot pass as a new one. `v0:` and `v1.` strings are recognised
only to refuse them, on `event-list`'s `after` and `event-ack`'s `cursor`, with `INVALID_CURSOR`
(not retryable) and the suggestion "The cursor predates this umbel's upgrade: list again without a
cursor (leave out after, or acknowledge a cursor event-list returns now), then use the cursors it
returns."

**Locators.** Only the version moves, to 3. The sealed revision keeps its `r1.` prefix: a revision
token is not a versioned shape in `versions.rs`, and changing it would refuse the positions a
`knowledge-list` caller holds, which item 6 does not ask for. An owner who wants it moved says so,
and it is a small follow-up.

**What else moves or keeps its version.** Under D234, `cursor-file.v0.json` shipped in the preview
holding cursor version 0, so it stays frozen as retired and `cursor-file.v1.json` holds cursor
version 2's plain form (owner, 2026-12-10). An event stays version 5 (never shipped before this
collapse) and its `cursor` now refers to `cursor.v2.json#/$defs/plain`, as `event-view.v1.json`
refers to `#/$defs/sealed`.

**The migrator** (`umbel workspace migrate`, extended). In each space's state, it moves:

- every version 0 cursor file under `state/spaces/<space>/cursors/` holding a version 0 cursor, to
  cursor file version 1 holding cursor version 2's plain form
- the `cursor` on every event line holding a version 0 cursor

Each cursor becomes `v2:` at the same space and sequence number: only the prefix changes, so a
stream copied from another space keeps the space it names. A file or line it cannot read back
exactly as written is `WORKSPACE_UNHEALTHY`, as is a spaces, space or cursors directory or a cursor
file that is a symbolic link (the backup does not follow one); a cursor file or cursor of a newer
version is `WORKSPACE_VERSION_UNKNOWN`. All are found before the backup, and nothing is written.
Each `migrated` entry is `{"shape":"cursor","file":…,"from":0,"to":2,"count":…}` for a space's
stream and `{"shape":"cursor-file","file":…,"from":0,"to":1,"count":…}` for its cursor files. A
second run finds nothing. The host refuses an unmigrated version 0 cursor file or event line
cursor with `WORKSPACE_MIGRATION_REQUIRED`, naming the migrator, and a newer umbel's cursor file
or cursor there as needing an upgrade; neither is replaced by an `event-ack`. A caller whose
positions are sealed is told neither the file's path nor the position it holds.

**Running it on a workspace** is the owner's, as #1931 says: with its servers stopped, run
`umbel workspace migrate backup=backups/pre-collapse` from the workspace. The backup goes to a new
directory inside the workspace and outside `state/`, which must not exist yet; the command refuses a
workspace with a PostgreSQL space. A client holding a cursor from before then lists again without
one.

**Not done here.** #4519's item 10 still needs the amendment the second pull request named; this
pull request does not edit #4519's branch.
