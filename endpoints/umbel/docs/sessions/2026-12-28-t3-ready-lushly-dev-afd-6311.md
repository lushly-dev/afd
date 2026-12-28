# Refuse a recall cut off at its match limit

- Date: 2026-12-28
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6311`

For [#6311](https://github.com/lushly-dev/afd/issues/6311), found while fixing
[#6210](https://github.com/lushly-dev/afd/issues/6210). An embedded recall reads one row past its
ceiling of 50,000 matches, plus one for each unsettled marker, then drops forgotten records and
counts what is left. Forgotten rows it had not allowed for used up that room, so the count could
fall to the ceiling or below while matches were left unread. Two states reach it: a forget whose
keys are destroyed after the markers are counted and whose rows are still in the snapshot, and an
older database file put back beside a newer key file, whose markers have settled.

A match query that fills its limit is now refused with `MEMORY_QUERY_TOO_BROAD`, as the issue
decided. The ceiling, the stored layout and the public API are unchanged. Two consequences:

- A recall that filled its limit is refused even if it had read every match that stays.
- With an older database file put back, the rows of settled markers count toward the ceiling, so a
  query that matches more than 50,000 rows is refused until it is narrowed.

PostgreSQL is not affected: it reads the keys in the matches' snapshot, and a query answered in SQL
alone is refused on the rows it fetched, before any is dropped.

`a_recall_cut_off_at_its_ceiling_is_refused_after_forgotten_matches_are_dropped` lowers the ceiling
to 5 and forgets two of 4 to 8 matches at each of those points. On 2026-12-28, before the fix, a
recall with 5 matches left answered 4 of them with no error, and one with 6 left answered 4 instead
of refusing. It passes with the fix (`cargo test --locked -p umbel-store-embedded --lib memory::read`).
