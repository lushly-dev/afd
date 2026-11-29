# budget.mjs's ceiling history moved to an archive

- Date: 2026-11-28
- Area: every other area
- Pull request: [#3119](https://github.com/lushly-dev/afd/pull/3119), on `lush/loam-budget-history-3085`, for [#3085](https://github.com/lushly-dev/afd/issues/3085)

`endpoints/loam/packages/web/scripts/budget.mjs` had reached the 1,500-line limit, almost all of it the dated
record of D115's raises above `CEILINGS`. That record moved, verbatim, to `budget-history.md` beside the script:
the long header as "The ceilings, phase by phase", and each row's comment block under its row's name. Each row
keeps its one-line trailing comment, and the script is 604 lines. From D115's end (2026-11-30) a raise is
recorded in `ceiling-amendments.mjs` (D161), as before. Earlier specification text that says `budget.mjs` records
a raise now means the archive; the archive's opening says so, rather than rewriting those records.

Verified 2026-11-28 on Windows with Node 26.13.1: `test/unit/ceiling-raises.test.ts` (42 passed), which parses
`CEILINGS` both ways, a count of D115 mentions, issue links and figures before and after (none lost), and
`pnpm verify`.
