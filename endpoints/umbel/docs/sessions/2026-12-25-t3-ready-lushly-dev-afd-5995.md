# Umbel `knowledge-stale`: read stale metadata from `DocMeta` without opening bodies

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5995` (Closes [#5995](https://github.com/lushly-dev/afd/issues/5995))

Eliminated per-document `doc_get` calls in `knowledge-stale` by exposing the three existing
staleness metadata fields (`stale_after`, `superseded_by`, and `verification_tier`) on `DocMeta`
without adding any stored columns or changing schemas:

1. **`umbel-store`**: Added `stale_after: Option<String>`, `superseded_by: Option<String>`, and
   `verification_tier: Tier` to `DocMeta` (with serde defaults for legacy JSON compatibility),
   populated them in `DocumentWrite::meta`, and asserted them (including updates on replacement)
   in `conformance::documents::revisions`.
2. **`umbel-store-embedded`**: Updated `SqliteStore::list_documents` to extract `$.staleAfter`,
   `$.supersededBy`, and `$.verification.tier` from the existing `documents.record` JSON column
   (guarded by `json_valid`, never reading `documents.bytes`, and keeping the `ReaderFilter`
   predicate in `WHERE` before extraction). On SQLite, a readable row with a corrupted `record`
   JSON now fails `list_documents` with a clean `StoreError::Corrupt` naming the document id
   (matching PostgreSQL's existing fail-closed behavior; unreadable corrupt rows remain invisible
   to callers without access).
3. **`umbel-store-postgres`**: `PgDocumentStore::list_documents` already reads `DOC_HEAD_SELECT`
   (`sealed_meta`, without `sealed_body`) and constructs `DocMeta` via `DocumentWrite::meta`, so
   the three fields are populated with no extra queries, decryptions, or schema changes.
4. **`umbel-plugin-knowledge`**: Removed `cx.doc_get(&space, &item.id)?` from `stale::run` and
   read `stale_after`, `superseded_by`, and `verification_tier` directly from each listed
   `DocMeta`, keeping identical reader filtering, successor resolution, and `knowledge-list` wire
   output.

Measured over 2,000 synthetic 8 KB documents before and after:
- Embedded SQLite: `2,008 -> 8` store calls (`-99.6%`), `18.151 MiB -> 0.703 MiB` returned
  (`-96.1%`, body bytes `15.625 MiB -> 0 B`), `2,157.12 ms -> 116.03 ms` (`18.6x` faster).
- PostgreSQL 16 (cold / warm id cache): `2,008 -> 8` store calls (`-99.6%`), `18.151 MiB ->
  0.703 MiB` returned (`-96.1%`), `xact_commit` `3,978 -> 27` cold / `3,967 -> 30` warm,
  `documents` TOAST blocks `12,900 -> 1,766` cold / `7,904 -> 1,750` warm, and
  `30,117.37 ms -> 3,689.68 ms` cold (`8.2x`) / `28,977.63 ms -> 2,630.55 ms` warm (`11.0x`).

Verified on 2026-12-25 with `pnpm check`, `cargo fmt --all --check`, `cargo clippy`, `cargo test`
across `umbel-store`, `umbel-store-embedded`, `umbel-plugin-knowledge`, and `umbel-store-postgres`
(against PostgreSQL 16), plus `findings.mjs prove` and `report-test-changes.mjs --prove-added`.
