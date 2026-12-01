# Phase 6 step 4f: PostgreSQL backend certified and differential suite

- Date: 2026-12-01
- Area: phase 6, backends
- Issue: [#3311](https://github.com/lushly-dev/afd/issues/3311)
- Pull request: [#3688](https://github.com/lushly-dev/afd/pull/3688)
- Branch: `t3/umbel-pg-certify-step-4f`
- Decision: [D235](../decisions.md) (amends D134)

Certified `umbel-store-postgres` at `Space` scope and added the across-backends differential and
knowledge-eval suite:

- **Certification scope split (`store/src/conformance/{mod,certify}.rs`, `schemas/certification.v1.json`, `tests/schemas/phase6.rs`):**
  - Added `CertificationScope::{Space, Full}`, `SPACE_GROUP_NAMES` (30 groups), `space_suite_cases()`
    (211 cases), `run_space`, `Report::space_certification`, `Report::assert_space_certified`,
    `Certification::satisfies`, and `Certification::verify_signed_for_scope`.
  - Added required `"scope": "space" | "full"` to `schemas/certification.v1.json` (kept at v1 since
    nothing writes certification reports until step 5 `#3312` and no preview has shipped) and updated
    both schema examples and `tests/schemas/phase6.rs`.
  - Proved in unit, schema, and integration tests that a `Space` report satisfies `Space` only,
    never satisfies `Full` (required for `deployment.state`), fails `assert_certified`, and breaks
    MAC verification if `"scope"` is tampered from `"space"` to `"full"`.
  - Embedded backend certification stays at `Full` scope (38 groups, 245 cases, 0 failures, 0 skips)
    unchanged; step 9 (`#3317`) raises PostgreSQL to `Full` scope once `store-postgres/src/state/`
    is built.
- **PostgreSQL space certification (`store-postgres/tests/it/conformance.rs`):**
  - Replaced the five separate partial group blocks with one unified `run_space` +
    `assert_space_certified` test running as the runtime role against separate PostgreSQL content
    and keyring clusters with SoftHSM (`Pkcs11KeyService`), signing the report with the keyring's
    `ATTEST_KEY` and asserting 30 groups, 211 cases, 0 failures, and 0 skips (including
    `concurrency`, `durability`, `instances`, and `crash`).
  - Local macOS verification on PostgreSQL 17.11: 30 groups, 211 cases, 0 skipped, 0 failed
    (168.45 s).
- **Differential & knowledge eval suite (`store-postgres/tests/it/differential.rs`, `store-postgres/src/memory/recall.rs`, `architecture.json`, `.github/workflows/umbel.yml`):**
  - Added dev-only `buildTimeExemptions` entry in `architecture.json` (`umbel-store-postgres` →
    `umbel-plugin-knowledge`, `#3311`).
  - Built `differential_corpus_and_queries_match_embedded_including_mid_rotation`: loads 2,000
    seeded documents (including `Ünïcödé`, CJK, combining sequences, and mixed-case ids) and 5,000
    memory records (including >32-token FTS5 snippet-windowing texts) into both backends, checks
    byte-ordered `list_documents` across five readers, runs 5,000 seeded knowledge queries on all
    four passes (clean, split-documents, cold-cache split-index `index_files` `[1, 2]`, and
    split-memory `memory_keys` `[1, 2]`) plus memory recalls across all five readers (clean and
    split-memory: 100 seeded cycling all 5 query forms + 3 targeted >32-token recalls by default,
    or 5,000 seeded + 3 targeted on scheduled/manual release runs; split-documents: 7 seeded + 3
    targeted; cold split-index: 3 targeted) + mid-rotation `check()`.
  - Built `differential_knowledge_eval_reports_are_equal_and_pass_gate`: runs
    `umbel-plugin-knowledge`'s real `knowledge-index` and `knowledge-eval` over the 1,050-file,
    2-space, 220-query `eval::fixture` (`DEFAULT_SEED`) on both embedded and PostgreSQL cleanly,
    mid-rotation against the pre-built index, and after a mid-rotation `knowledge-index` rebuild
    across split `alpha` document epochs `[1, 2]`, asserting byte-identical stable reports and
    passing `eval::gate::check` against `plugins/knowledge/eval/baseline.json` (recall@10 1.0,
    nDCG@10 0.9273, 0 leaks).
  - Ported SQLite FTS5 `snippet()` windowing (`fts5SnippetScore`, `fts5SentenceFinderCb`, centered
    windowing, `iStart < iBestStart` skip) and phrase-boundary coalescing into
    `store-postgres/src/memory/recall.rs` (`build_snippet`), matching SQLite FTS5 across short and
    >32-token texts (verified in unit tests and directly against SQLite FTS5 in `differential.rs`).
  - Added a scheduled/manual `--release` step in `.github/workflows/umbel.yml`'s `backends` job
    (`UMBEL_DIFFERENTIAL_FULL_RECALL=1`, `timeout-minutes: 45`) to run all 5,000 memory recalls
    cleanly and mid-rotation while keeping per-PR runs fast on PostgreSQL 16, 18, and 19.
