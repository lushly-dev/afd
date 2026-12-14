# Epic cost ledger

What each closed cross-language epic cost, by language, and the parity gap count when it closed.
Decision S4 of the [implementation-strategy record](../features/complete/implementation-strategy/proposal.md#the-owners-decisions)
([#3133](https://github.com/lushly-dev/afd/issues/3133)): the next review of how AFD implements its
contract reads its figures here instead of pulling them out of git by hand.

## Recording an epic

When an epic closes ([closing an epic](../../.claude/skills/triage-issues/references/epics.md#closing)),
pass its merged pull requests to the script:

```bash
node scripts/epic-cost.mjs <pr>...
```

It prints a table for the epic's `STATUS.md`, under a `## Cost` heading, and the row to add below,
with `<epic>` where the epic's name and issue go. List the pull requests that carry the feature in
every language, from its spec to its last port. Leave out one that also carries unrelated work, and
say so in the row's notes. Add the row in the same pull request that closes the epic.

The counting rules are the record's, and the script's header lists them: lines are insertions in
each squash commit; a path's language is its prefix; a test is a test folder or test file name; a
vector harness is a file outside `spec/` with `vectors` in its name; elapsed time runs from the
first pull request's opening to the last one's merge. The gap count is the Planned, Partial and No
cells in the [capability matrix](../language-parity.md#capability-matrix) at the last merge
(`node scripts/epic-cost.mjs --gaps <commit>`). Every new profile is ported to all four
languages, since the owner kept C++ on the full contract (S3, rejected).

## Epics

Lines added. Tests are the share of the four languages' lines that are tests; harnesses are a
share of the total.

| Epic | Pull requests | Last merge | Spec and vectors | TypeScript | Rust | Python | C++ | Docs and other | Total | Tests | Harnesses | Elapsed | Gaps after |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Apps exposure](../features/complete/apps-exposure/STATUS.md) | #1591, #2348 | 2026-11-23 | 1,138 | 608 | 329 | 995 | 817 | 311 | 4,198 | 65% | 1,646 (39%) | 4 days 18 hours 46 minutes | 54 |
| [Journal seams](../features/complete/journal-seams/STATUS.md) ([#2677](https://github.com/lushly-dev/afd/issues/2677)) | #2796, #2846, #2865, #2937, #2989, #3012 | 2026-11-28 | 950 | 1,327 | 1,954 | 1,822 | 1,852 | 85 | 7,990 | 73% | 4,411 (55%) | 1 day 5 hours 47 minutes | 46 |
| [Idempotency keys](../features/complete/idempotency-keys/STATUS.md) ([#2672](https://github.com/lushly-dev/afd/issues/2672)) | #2803, #2864, #3051, #3058, #3060, #3101, #3274 | 2026-11-29 | 2,846 | 4,060 | 3,767 | 4,516 | 3,321 | 290 | 18,800 | 51% | 4,858 (26%) | 2 days 13 hours 27 minutes | 30 |

Notes:

- The Apps exposure row is the record's measurement, rerun with the script. The Journal seams and
  Idempotency keys rows were remeasured when their epics closed on 2026-11-29, adding #3012 to
  Journal seams and #3101 and #3274 to Idempotency keys. Apps exposure's elapsed time here starts
  when #1591 opened. The record starts it at that branch's first commit, which makes it 5 days 14
  hours.
- Idempotency keys leaves out step 1 (#2794), whose pull request also carried two unrelated fixes,
  and #3106, which carried its C++ actor-scope fix (#3091) with unrelated secret-calls work.
  Journal seams leaves out step 0 (#3040), which only pinned existing behavior, and #3205, which
  fixed the fractional approval TTL (#3054) alongside #3140's UTF-16 digest-sort fix.

## Gap count over time

Rerun with `node scripts/epic-cost.mjs --gaps <commit>`. The rows before 2026-11-28 are from the
record's [gap count](../features/complete/implementation-strategy/proposal.md#the-gap-count).

| Date | Commit | Planned | Partial | No | Total |
| --- | --- | --- | --- | --- | --- |
| 2026-09-28 | `8abba6092` | 0 | 34 | 34 | 68 |
| 2026-10-25 | `44a96d7e0` | 0 | 31 | 28 | 59 |
| 2026-11-07 | `d88b71d7a` | 25 | 33 | 28 | 86 |
| 2026-11-17 | `67ca558ab` | 24 | 33 | 24 | 81 |
| 2026-11-20 | `68b002499` | 28 | 27 | 24 | 79 |
| 2026-11-21 | `c532db2ba` | 31 | 24 | 24 | 79 |
| 2026-11-23 | `c945cb0c8` | 9 | 25 | 17 | 51 |
| 2026-11-25 | `5b0744f95` | 8 | 23 | 4 | 35 |
| 2026-11-27 | `b96288b7e` | 22 | 22 | 4 | 48 |
| 2026-11-28 | `e7f7b6466` | 5 | 24 | 4 | 33 |
| 2026-11-29 | `1f8b4bfc4` | 3 | 24 | 3 | 30 |
