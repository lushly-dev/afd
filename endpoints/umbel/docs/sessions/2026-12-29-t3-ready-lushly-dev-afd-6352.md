# Recover refused reviews that still name a proposal

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6352`

For [#6352](https://github.com/lushly-dev/afd/issues/6352), the curator withdraws the old
proposal on a refused review before drafting again. A review that already lost its proposal
id still needs a person to decide the open proposal. Phase 4 section 7.3 already explains
that equal or conflicting records read in different runs become separate candidates.

On 2026-12-29 the synthetic review test reproduced `PROPOSAL_ALREADY_OPEN` on the base.
The candidate test reproduced the same refusal when the planner skipped only the first
50 withdrawals. It checks that the next run withdraws the draft that had to wait.
