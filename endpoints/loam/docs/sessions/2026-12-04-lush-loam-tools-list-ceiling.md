# Phase 6 follow-up #3830: section 14's `tools/list` ceiling

- Date: 2026-12-04
- Area: phase 6, hosts and distribution
- Pull request: [#4088](https://github.com/lushly-dev/afd/pull/4088)

- **Section 14's `tools/list` row goes from 50 to 7 ms, approved by the owner on 2026-12-05**
  ([the decision](https://github.com/lushly-dev/afd/pull/4088#issuecomment-7442305788))
  ([14.4](../phases/6-hosts/spec.md#144-amended-2026-12-04-the-toolslist-ceiling-3830)). The
  `Hosted development profile` job's high end was 5.3 ms in 404 runs; the ceiling is that plus 25%,
  rounded up.
- **Read every event the job gates, not `main` alone:** `main`'s high end was 4 ms, and the 5 ms
  it gave would have failed a merge queue run that passed. The review found it.
- The high ends and the ceiling are in `test/hosted/budget.ts`, beside P6-H1's, and
  `cold-start-budget.test.ts` derives one from the other. A run outside CI keeps its 500 ms bound.
