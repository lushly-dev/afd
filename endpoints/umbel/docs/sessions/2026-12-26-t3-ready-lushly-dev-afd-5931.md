# Embedded memory list paging past unreadable records

- Date: 2026-12-26
- Area: phase 3, memory and context
- Branch: `t3/ready-lushly-dev-afd-5931`

For [#5931](https://github.com/lushly-dev/afd/issues/5931), `SqliteMemoryStore::read_list`
(`endpoints/umbel/store-embedded/src/memory/read.rs`) now reads candidate rows in bounded
fetches (starting at `limit + 1`, doubling up to `MAX_LIST_FETCH = 1024`) inside a single
SQLite read transaction until `limit + 1` readable records open or rows run out. Unreadable
records (`KeyAbsent` / `SealInvalid`) are counted once on the page whose read passes over
them (trailing lookahead rows belong to the next page when `more` is true, or to the final
page when rows run out), and forgotten records with destroyed key markers are skipped without
being counted. PostgreSQL's paging and `#4540`'s shared rules remain untouched.

Verification:
- `memory_list_paging` in `umbel-store-embedded` failed on `main` (`51f60ec81`) before the fix
  and passed all 8 cases after it (including lost newest, lost full page, lost middle without
  double counting, lost oldest, all lost, damaged seal, unsettled forgotten markers, tied
  timestamps, and multi-fetch runs).
- Added cross-backend conformance case `memory_erase::list_pages_past_stopped_erasures` in
  `umbel-store`; passed on embedded certification (`umbel-store-embedded` `conformance::`) and
  on PostgreSQL 16 (`umbel-store-postgres`).
- Added caller regression tests confirming `memory-export` (`umbel-plugin-memory`) and the
  curator's rotating scan (`umbel-plugin-curator`) reach older readable records past
  unreadable ones.
