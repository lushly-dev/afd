---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Compliance, recorded rule checks and trends move from violet-afd into `@lushly-dev/violet-core/analysis` ([#1781](https://github.com/lushly-dev/afd/issues/1781)):

- **`analyzeCompliance(scope, input)`** returns the report `violet-analyze-compliance` answers with, and throws a `VALIDATION_FAILED` `TokenDomainError` (a new `ErrorCodes` entry, the code the command already used) when the node's tokens cannot be validated.
- **`recordCheckSnapshot(scope, { rootId, takenAt, id, actor })`** checks the rules on a subtree, stores the snapshot and compares it with the one before. `id` may be a function, called only once the check succeeds, so a refused request draws nothing from a host's id source. `issueKey` and `compareIssues` come with it.
- **`analyzeTrends(scope, input, { now })`** returns what `violet-analyze-trends` answers with, read against the clock you pass. `parseAuditTime`, `daysBetween` and `MAX_TREND_DAYS` come with it.

Each keeps a bound caller inside its branch, as the other analysis functions do. violet-afd's commands answer as before. One export changes, for the better: violet-afd's `recordCheckSnapshot(context, rootId, takenAt)`, called with a bound context and no root, used to count and compare the whole tree; it now records the bound node, as `violet-analyze-snapshot` always did.
