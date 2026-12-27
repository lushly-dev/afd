# Umbel: batch document metadata lookups in `knowledge-search`

- Date: 2026-12-26
- Area: every other area
- Pull request: [#6114](https://github.com/lushly-dev/afd/pull/6114) on `t3/ready-lushly-dev-afd-5998` (Closes [#5998](https://github.com/lushly-dev/afd/issues/5998))

Replaced per-hit and per-neighbour `doc_list` prefix lookups in `knowledge-search` with exact-id
batched metadata lookups so a search right after a write makes 2 metadata store queries instead
of 30 and never triggers a full-collection ID scan on PostgreSQL:

1. **`umbel-store`**: Added `MAX_DOC_META_LOOKUP` (1,000) and `DocumentStore::documents_meta`
   (defaulting to deduplicated per-id `get_document` with limit validation), registered it in
   `store/capabilities.json`, and extended `conformance::documents` and `conformance::access`
   without changing the suite v5 case count.
2. **`umbel-store-embedded`**: Implemented `SqliteStore::documents_meta` as a single
   `SELECT ... FROM documents d WHERE d.doc IN (...)` with `and_doc_readable` and `meta_from_row`,
   never reading `documents.bytes`.
3. **`umbel-store-postgres`**: Implemented `PgDocumentStore::documents_meta` as a single
   `with_read_snapshot` query (`SELECT DOC_HEAD_SELECT FROM documents WHERE id_lookup = ANY($1)`
   with reader `access && $2` and forced RLS) across `many_epoch_lookups`, bypassing `id_cache`
   and full-collection scans while keeping full `wrapped_key`, `sealed_mirror`, `sealed_id`,
   `sealed_meta`, and duplicate-across-epochs verification without reading `sealed_body`.
4. **`umbel-sdk` & `umbel` host**: Added `DocumentServices::doc_metas`, `Cx::doc_metas`,
   `Reader::doc_metas`, `SpaceCx::doc_metas`, `TestServices`, and `CallServices` wiring.
5. **`umbel-plugin-knowledge`**: Added `View::doc_metas` and `doc::metas` (deduplicating and
   chunking by `MAX_DOC_META_LOOKUP`), and updated `search_space` (one batch for the top `limit`
   scored hits, with a single tail fallback only when stale deleted/unreadable hits leave fewer
   than `limit`) and `expand_into` (one batch for all non-present neighbours).

Measured on 2,000 synthetic documents (`handbook/doc-0000`..`handbook/doc-1999`, 10 matching hits
with 2 distinct linked neighbours each = 20 expanded neighbours) for one `knowledge-search`
(`limit: 10`, `expand: true`) immediately after a document write (debug build):
- **SQLite**: document metadata lookups `30` `doc_list` -> `2` `doc_metas` (`30` exact IDs);
  metadata lookup time `709.50 ms` -> `3.94 ms` (`180.1x`); full search `744.76 ms` -> `45.08 ms`
  (`16.5x`).
- **PostgreSQL 16**: document metadata store snapshots `30` `doc_list` -> `2` `doc_metas`
  (`60` -> `4` PG document-metadata transactions including `read_head_hint`); `id_cache` misses
  `1` -> `0` (full 2,000-row collection scan eliminated); decrypted document rows `2,030`
  (`2,000` `DOC_ID_SELECT` + `30` `DOC_HEAD_SELECT`) -> `30` (`0` + `30`, `-98.5%`); observed
  `pg_stat_database.xact_commit` delta `63` -> `32`; metadata lookup time `1,632.28 ms` ->
  `62.06 ms` (`26.3x`); full search `2,007.66 ms` -> `392.86 ms` (`5.1x`).
