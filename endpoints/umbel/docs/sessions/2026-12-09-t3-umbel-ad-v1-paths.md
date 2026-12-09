# The AD v1 paths left untested after D252, pinned

- Date: 2026-12-09
- Area: phase 6, backends
- Branch: `t3/umbel-ad-v1-paths`, for [#4809](https://github.com/lushly-dev/afd/issues/4809)

After [D251](../decisions.md) and [D252](../decisions.md), no supported path leaves memory sealed with associated
data version 1 in PostgreSQL, so three branches lost their tests. A space restored before D252 can still hold such
memory, so this branch keeps all three and pins them with tests instead of removing them. It changes no
production code.

In `tests/it/moves/edges.rs`'s `parity_pg_to_pg_ad_v1_lagging_index_empty_graph_and_long_lived_host`, in order:

- A copy of the embedded archive whose memory `authority` is damaged (manifest re-hashed so it still verifies) is
  refused by the restore's reseal, which runs before the importer, as `STORE_RESTORE_INVALID` with
  `details.file: memory.jsonl` (`src/archive/reseal_pg.rs`); the importer's own refusal carries no `details.file`.
- The undamaged archive restored with `keys=` arrives at version 2 (D252), as before this branch; the space is then
  dropped and re-created empty.
- The version 1 source is built the way a restore made one before D252: the embedded archive is imported with its
  key file through `PgSpaceAdmin::import_archive_verified`, which does not reseal.
- A PostgreSQL backup of the version 1 space carries the records at `aad: 1` under wrapped keys. Restored into the
  same backend on the same keyring, they stay at version 1 with `memoryKeys: present` (verbatim). Restored onto
  the other backend on the same keyring, their keys are rewrapped and so reach the restore's key map, and
  `pg_reseal_v1` still keeps them at version 1.
- A move from that rewrapped space between PostgreSQL backends reseals both memory tables at version 2
  (`reseal_v1_if_live_for_pg`, `src/moves/channel.rs`), and the record reads back.

Verified 2026-12-09 on shadow-1 with the unpacked PostgreSQL 16:
`cargo test -p umbel --features store-postgres --test it -- moves::edges::parity_pg_to_pg_ad_v1` passes, and fails
when each of the three branches is broken in turn: the move's reseal made a pass-through, the reseal's `Invalid`
mapping without `details.file`, and the `pg_reseal_v1` filter removed. The same-backend verbatim restore alone did
not catch the last one, because its preserved keys never reach the key map; the cross-backend restore does.
`cargo clippy -p umbel --features store-postgres --all-targets -- -D warnings` is clean.

D252's entry in the [decision log](../decisions.md) cited this test for a restored version 2 archive moved between
PostgreSQL spaces; its citation now says what the test pins. That version 2 move stays covered by
`tests/it/moves/lifecycle.rs` (embedded to pg1, then pg1 to pg2).
