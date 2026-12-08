# The store backends answer six more review rows alike

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4693](https://github.com/lushly-dev/afd/pull/4693), on `t3/umbel-store-rows-4539`

The [store backends review](../review-store-backends-2026-12-06.md) section 4 rows 7, 10, 12, 15, 17 and 23 are
settled on engineering grounds ([#4539](https://github.com/lushly-dev/afd/issues/4539)). Where a rule should not
depend on the engine it now lives in `umbel-store` and both backends call it (D245):

- Row 7: at a task limit the oldest finished task goes, a tie in `updated_ms` going to the least task id. PostgreSQL
  broke it by the keyed `id_lookup`; it now locks the finished rows in `updated_ms` order, opens those tied at the
  first and compares their ids, so a row a concurrent purge deletes cannot leave the tied set empty.
  PostgreSQL also counted `input_required` as finished there; only completed, failed and cancelled tasks are now
  candidates, as on embedded. Among owners holding as many finished tasks at the total limit, the least owner digest
  is the largest holder on both. The trait's `create` says so.
- Row 10: a usage record whose id is already stored is skipped and the rest of its batch appended. Embedded failed the
  whole batch on its `UNIQUE` column; it now inserts `ON CONFLICT (id) DO NOTHING`, as PostgreSQL does.
- Row 12: a cursor read checks its key and every legacy key before it reads any (`check_cursor_keys`). Embedded
  checked each key only when it reached it, so a bad legacy key behind a found record went unrefused. Both check the
  space first.
- Row 15: the record lane's refusal of a derivation read is one error, `umbel_store::lane::derivation_refused`.
- Row 17: an edge whose summed weight overflows is PostgreSQL's `Io` error, `umbel_store::summed_weight_overflows`;
  embedded maps SQLite's `integer overflow` onto it in `subgraph`, `neighbors` and `edges_of_kind`.
- Row 23: a freeze or retired mark is checked by `FreezeMark::check` and `RetiredMark::check`, which parse the time with
  `parse_instant`. Embedded checked only that it was not empty. PostgreSQL also accepted an offset or a lowercase `z`
  there, which it now refuses; the host writes these marks in the `Z` form.

The host-state differential (`store-postgres/tests/it/differential_state.rs`) has no `KNOWN` entry left, so its
seeded sequence now evicts and sends a duplicate usage id beside a new record. Rows 7, 10 and 12 are pinned by new
settled cases in `umbel-store` (`conformance/host_state/settled.rs`), which both backends run, and rows 15, 17 and 23
by `store-postgres/tests/it/settled_store.rs`, which calls both backends. Row 7's case ties ten tasks created out of id
order in six owners and also ties two owners at the total limit; row 23's refuses an impossible date, an offset and an
offset `retiredAt`; row 17's checks all three graph reads.

The owner decided row 25 on 2026-12-08 ([D248](../decisions.md)): a move's state transitions get one rule in
`umbel-store` with [#4540](https://github.com/lushly-dev/afd/issues/4540), replacing their 2026-12-07 answer of a
PostgreSQL-only table. It is not built here. Row 26, what a restore should refuse, stays open for the owner.
