# A restore into PostgreSQL reseals memory as a move does

- Date: 2026-12-09
- Area: phase 6, backends
- Branch: `t3/umbel-row26-import-check`, under [#4539](https://github.com/lushly-dev/afd/issues/4539)

Settles the associated-data version half of the [store backends review](../review-store-backends-2026-12-06.md)
section 4 row 26 ([D252](../decisions.md)). The missing-keys half failed closed in #4759 ([D251](../decisions.md)).

- `store-restore` into PostgreSQL reseals at version 2 every live memory record sealed with associated data version 1
  whose key the embedded key file supplies (`keys=`), with the move's `reseal_archived_memory_v1_to_v2`, which keeps
  the content digest. Before, the restore kept version 1 and a move of the same data resealed it at version 2.
- A damaged record is refused as `STORE_RESTORE_INVALID` naming `memory.jsonl`, the importer's code for it.
- Records whose keys a PostgreSQL archive's wrapped descriptors bring are not resealed: a same-keyring restore keeps
  them verbatim, so its `archive_digest` holds.

Pinned by `tests/it/archive/pg.rs`, which finds both memory tables at version 2 after the keyed restore and every live
record at `aad: 2` in a later PostgreSQL backup, and by `tests/it/moves/edges.rs`, which restores with the keys and
expects version 2 before and after its PostgreSQL-to-PostgreSQL move.

This branch first built row 26 as decided at 03:23Z: refuse only a missing descriptor, and import a descriptor
without its key material unreadable with a warning. The owner confirmed fail closed at 09:48Z, which #4759 built with
its own shared coverage check, so this branch dropped its check and kept the reseal. With #4759 and this change, no
supported path leaves version 1 memory in PostgreSQL. A move of version 1 memory between PostgreSQL spaces therefore
no longer has a test that builds its source.
