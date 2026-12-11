# Fix concurrent proposal apply clobbering approved records (#4943)

- Date: 2026-12-11
- Area: every other area
- Pull request: [#4969](https://github.com/lushly-dev/afd/pull/4969), on `t3/fix-concurrent-auto-approve`

Diagnosed [#4943](https://github.com/lushly-dev/afd/issues/4943) (`auto_approve::two_calls_at_once_apply_the_draft_once`
failing in `umbel.yml` run 48667194202 with both concurrent calls returning `PROPOSAL_CONFLICT`) as a product race in
`endpoints/umbel/plugins/knowledge/src/proposal/apply.rs` affecting both `knowledge-auto-approve` and a person's
`knowledge-approve` across file-backed and store-held collections.

When Call 1 moved a proposal `pending -> approved` (Step 1) and Call 2 read that `approved` record before Call 1
completed Step 2 (`content_replace`) or Step 3 (`doc_put`), Call 2 skipped Step 1, lost the content/document write, and
called `apply_failed()`. `apply_failed()` blindly re-fetched the latest proposal record (`common::get`) and wrote
`result.error` back over it—either advancing the `approved` record's hash before Call 1's Step 4 CAS (`applied`),
making both calls fail with `PROPOSAL_CONFLICT`, or reverting an already-`applied` (or redacted) proposal back to
`approved`.

The fix builds `approved_record` at `meta_hash` once after Step 1, compare-and-sets `apply_failed()` against
`approved_record` (returning `save_next`'s `PROPOSAL_CONFLICT` on CAS loss and dropping the invalid reject suggestion),
and skips `apply_failed()` in favor of `concurrent_conflict()` when a Step 2 conflict already holds `final_hash` or a
Step 3 conflict either matches `applied_by_this_decision` or can no longer read the document (for example after an
access-narrowing apply).

**Verified.** On 2026-12-11, four deterministic race tests in
`endpoints/umbel/plugins/knowledge/tests/it/store_held_apply.rs` failed on unpatched `main` (`d3d77ae4afef`) and passed
after the fix; `cargo test --locked -p umbel-plugin-knowledge` passed (25 unit, 298 integration), along with 100/100
runs of `auto_approve::two_calls_at_once_apply_the_draft_once` and 50/50 runs of `store_held_apply::race`.
