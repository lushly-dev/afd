# Both store backends run the person decision core from one rule in umbel-store

- Date: 2026-12-14
- Area: phase 6, backends
- Pull request: [#5207](https://github.com/lushly-dev/afd/pull/5207), on `t3/4540-person-decision-core`

The second domain of [#4540](https://github.com/lushly-dev/afd/issues/4540) under
[D245](../decisions.md): how both store backends render preview pages, evaluate page choices
(`Next`, `Previous`, `Approve`, `Decline`), verify hosted login proofs, and validate assurance
`level`/`evidence` pairs. Embedded's `store-embedded/src/state/person.rs` and PostgreSQL's
`store-postgres/src/state/person.rs` + `person_rows.rs` each carried their own copy of these
pure rules.

- `umbel_store::state::person` (re-exported from `umbel_store::state`) now holds
  `Decision::apply_render` (`RenderTransition`), `Decision::apply_choice` (`DecisionTransition`),
  `LoginProof::from_snapshot` (`LoginSnapshot`), `level_agrees`, `VerifiedLogin::is_valid`,
  `same_digest`, `MAX_DECISION_LIFE_MS`, and `VERIFIED_LEVEL`.
- Both `SqlitePerson` and `PgPersonStore` call these pure rules and keep only their storage,
  locking, sealing, and transaction commit boundaries. The duplicated `excluded_after`,
  `same_digest`, `level_agrees`, render transition, decision transition, and login proof checks
  were removed from both backends (~311 lines net removed across the two backend crates).

Comparing both backends before extraction showed matching behavior across every rule in this
domain. `store-postgres/tests/it/person_decision.rs` pins that behavior against both
`SqlitePerson` and `PgPersonStore` (render lifecycle, page-hash and page-count change clearing,
cross-page duplicate refusal, 24-hour expiry capping and login-expiry propagation, multi-page
navigation and `excluded` arithmetic up to `MAX_EXCLUDED`, local/hosted isolation, `!current` vs
`Stale` vs `!every_page_seen` guard ordering, `Decline` fallback hashes, login proof usability,
and `level`/`evidence` validation). Its baseline run before extraction passed 4/4 on both
backends, and continues to pass after extraction alongside `umbel-store` unit tests (109 passed),
`umbel-store-embedded` state and conformance suites, `umbel-store-postgres` `differential_state`,
`capability_register`, `state`, `state_move`, and `state_hardening::person`, and `umbel`
`shared::person` (16 passed).

No store traits, conformance suite cases, or D240 move policies were changed. Archived-standing
differences remain in [#5158](https://github.com/lushly-dev/afd/issues/5158), and `#4540`'s
remaining domains (match/rank helpers, memory ranking/formats, and the four uncalled shared
helpers) stay open on `#4540`.
