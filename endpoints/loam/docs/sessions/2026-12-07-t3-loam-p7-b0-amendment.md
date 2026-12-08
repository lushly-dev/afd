# Phase 7 B0, milestone B's amendment

- Date: 2026-12-07
- Area: phase 7, builder (specification only)
- Issue: [#4654](https://github.com/lushly-dev/afd/issues/4654), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Pull request: [#4663](https://github.com/lushly-dev/afd/pull/4663), on `t3/loam-p7-b0-amendment`

Wrote milestone B of the [phase 7 specification](../phases/7-builder/spec.md#101-where-each-record-lives-d211-d223)
to milestone A's elevation: where each team record lives, the team version and its transitions, the eleven commands
with their inputs, outputs, lists and lanes, the order of refusals, the server's tables and check, the snapshot and
the copy, revocation, install, and P7-B1 to P7-B4 as exact checks. D206 to D211, decided on 2026-12-05, are made exact
there; six decisions the approved text left open are proposed as D223 to D228, and one point that would change an
approved line, section 6's owners seeing every artifact, is the owner's Q10 (O20 in the decision log). The trust
review put two more to the owner: Q11, whether a team install may hold the write half of its grants (D227, O21), and
Q12, whether an approval stands after its approver or publisher leaves (D226, O22).

Read against the code on `main` at `1b2f3f8f0`: phase 6's trust-record lane (`kernel/src/trust-records.ts`'s
`SERVER_COMMANDS` and `TrustRecordSnapshotV1`, the 60-second refresh), the builder's version and install rows
(`kernel/src/builder/records.ts`, `artifacts.ts`, `versions.ts`), the seeds of `p7-team` and its overlays
(`kernel/scenarios/p7-drafts.ts`), `appCallable` (`kernel/src/apps/port-callable.ts`), which shows that a team
install's `projects` and `settings` grants only read, and `HUMAN_COMMANDS` and `OWNER_COMMANDS`.

The `milestone-b/` scenarios are exact: their headers, and `install-a-team-app`'s new first step with
`app-team-list`. Checked with `afd scenario validate`, dry-run `validateScenario` and `scenarioCoverage`: 13 files,
79 steps, 0 errors. The review and its record are in the specification's [B0's review](../phases/7-builder/spec.md#b0s-review-2026-12-07).

On 2026-12-08 the owner answered Q10 to Q12, each (a) as recommended ([record](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7508962490)), and D223 to D228
were marked decided; the pull request was made ready. Steps 11 to 13 start once it lands.
