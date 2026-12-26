# Umbel: batch document existence checks without loading bodies

- Date: 2026-12-26
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5996` (Closes [#5996](https://github.com/lushly-dev/afd/issues/5996))

Eliminated full-document loads when checking whether link or curator targets exist:

1. **`umbel-store`**: Added `MAX_DOC_EXISTS_LOOKUP` (1,000) and `DocumentStore::documents_exist`
   (defaulting to per-id `get_document` with deduplication and limit validation), and extended
   `conformance::documents` and `conformance::access` without changing the suite v5 case count.
2. **`umbel-store-embedded`**: Implemented `SqliteStore::documents_exist` as a single
   `SELECT d.doc FROM documents d WHERE d.doc IN (...)` with `and_doc_readable`, never reading
   `documents.record` or `documents.bytes`.
3. **`umbel-store-postgres`**: Extracted `DOC_ID_SELECT` and `open_document_id_verified` in
   `documents_codec.rs` (shared with `list_documents`) and implemented
   `PgDocumentStore::documents_exist` as a single `WHERE id_lookup = ANY($1)` query without
   `sealed_body` or `sealed_meta`, preserving full `wrapped_key`, `sealed_mirror` (`mirror.verify`
   across all plain/lookup columns including `id_lookup` and `access`), and `sealed_id` tamper
   verification plus duplicate-across-epochs detection.
4. **`umbel-sdk` & `umbel` host**: Added `DocumentServices::doc_exists`,
   `DeriveServices::derive_documents_exist`, `Cx::{doc_exists, derive_documents_exist}`,
   `Reader::doc_exists`, `SpaceCx::doc_exists`, `TestServices`, and `CallServices` wiring.
5. **`umbel-plugin-knowledge`**: Updated `knowledge-index` to preserve the exact 10,000-target
   cap across all distinct targets in iteration order (`select_capped_targets`), reuse documents
   already loaded in the run, batch remaining admitted targets via `derive_documents_exist` for
   unsealed callers (skipped on sealed runs), and batch sealed-caller checks via `doc_exists`
   (reusing only visible in-run entries from `view.visible` so hidden touched documents never
   bypass `doc_exists` or alter `brokenLinksComplete`).
6. **`umbel-plugin-curator`**: Added `evaluate::evaluate_batch` (keeping `evaluate::evaluate`
   compatible) and updated `curator-candidates` and `curator-plan` to batch deduplicated ready
   target checks through `doc_exists` instead of per-candidate `doc_get`.

Measured over 500 synthetic 8,192-byte link targets (`handbook/target-000`..`handbook/target-499`)
before and after on SQLite and PostgreSQL 16 (debug build):
- Incremental `knowledge-index` (1 hub linking 500 targets): link-target queries `500 -> 1`
  (`derive_document` `501 -> 1`), target-check bytes `4,579,000 B -> 9,500 B` (`-99.79%`, target
  body bytes `4,096,000 B -> 0 B`); SQLite `2,921.69 ms -> 154.14 ms` (`19.0x`), PG 16
  `14,657.00 ms -> 7,734.04 ms` (`1.9x`), PG `xact_commit` `1,072 -> 71`, PG TOAST blocks
  `1,014 -> 15`.
- Incremental sealed `knowledge-index` (SQLite): `derive_document` `501 -> 1`, `doc_list`
  `500 -> 0`, `doc_exists` `0 -> 1` (`9,500 B`), `4,182.42 ms -> 210.41 ms` (`19.9x`).
- Rebuild `knowledge-index` (501 docs loaded in-run): `derive_document` `1,001 -> 501` (`0`
  external existence queries), bytes `9.17 MB -> 4.59 MB` (`-50.0%`).
- 500 target existence checks (`get_document` vs `documents_exist`): queries `500 -> 1`, bytes
  `4,579,000 B -> 9,500 B` (`-99.79%`); SQLite `398.27 ms -> 17.10 ms` (`23.3x`), PG 16
  `7,134.86 ms -> 181.06 ms` (`39.4x`), PG `xact_commit` `993 -> 57`, PG TOAST blocks `988 -> 0`.
