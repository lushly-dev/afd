# Both store backends share record-lane matching and ranking rules in umbel-store

- Date: 2026-12-14
- Area: phase 6, backends
- Pull request: [#5246](https://github.com/lushly-dev/afd/pull/5246), on `t3/share-matching-ranking-helpers`

The third domain of [#4540](https://github.com/lushly-dev/afd/issues/4540) under
[D245](../decisions.md): how both store backends pool candidates, maintain bounded streaming
meaning pools, validate and normalize query vectors, plan term gathers, compute bidirectional
BM25 `words(q, d)` scores, rank and round fused match hits, and order/paginate `FindOrder::Rank`
pages. Embedded's `store-embedded/src/lane/{matching,rank}.rs` and PostgreSQL's
`store-postgres/src/lane/{matching,rank}.rs` each carried their own copy of these pure rules.

- `umbel_store::lane::ranking` now holds `GatherPlan`, `plan_gather`, `ScoredCandidate`,
  `rank_find_page`, `MatchCandidate`, `MeaningCandidate`, `RankedMatch`, `query_corpus`,
  `query_own_score`, `directed_query_to_record`, `keep_pool`, `insert_top_meaning`,
  `score_pool_words`, and `rank_match_pool`. `umbel_store::lane::MatchVectors::unit_queries`
  validates and unit-scales incoming query vectors in one pass.
- Both `SqliteStore` and `PgDocumentStore` call these pure helpers while preserving their own
  SQL/portal queries, RLS/keyed lookups, sealing, locking, and transaction boundaries (~303 lines
  net removed across the two backend crates).
- `plan_gather` uses `checked_add` instead of bare `+` so a bound near `u64::MAX` cannot overflow
  or silently accept an overflowing sum.

Comparing both backends before extraction showed matching behavior across `keep_pool`,
`insert_top_meaning`, bidirectional scoring, gather planning, and ranked-find pagination.
`store-postgres/tests/it/lane_matching_ranking.rs` pins that behavior against both `SqliteStore`
and `PgDocumentStore` (words pool > `MATCH_POOL` truncation and four-decimal UTF-8 byte-order
tie-breaking, bidirectional asymmetry in both directions, `k` and `MAX_IDENTICAL` caps,
`insert_top_meaning` > `MATCH_POOL` streaming ties, words+meaning union, tokenless query with
vectors, `MeaningState::Incomplete` fallback, invalid query vector refusals, lowered
`gather_postings` `cut` semantics with and without key filters, and `FindOrder::Rank` tie-breaks
and cursor pagination). Its baseline run passed on both unmodified backends, and continues to pass
after extraction alongside `umbel-store` unit/integration tests (118 + 50 passed),
`umbel-store-embedded` `lane::` unit tests (10 passed after moving the 2 duplicate `keep_pool`/
`insert_top_meaning` unit tests to `umbel-store`) and `matching`/`lane` integration &
conformance suites (45 passed), and `umbel-store-postgres` `lane_matching_ranking`, `lane`,
`lane_regressions`, and `capability_register` suites (18 passed).

No store traits, conformance suite cases, D240 move policy, or memory formats were changed.
`#4540` stays open for the remaining domain (memory ranking/stored formats and the four uncalled
shared helpers).
