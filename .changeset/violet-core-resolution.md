---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Token resolution, deviations and interface checks move from violet-afd into `@lushly-dev/violet-core/analysis` ([#1781](https://github.com/lushly-dev/afd/issues/1781)), as plain functions of a store and an input:

- **`resolveNodeTokens(scope, input, view?)`**: a node's resolved tokens as `violet-token-resolve` answers with them. `resolveNode` also returns the node record it read. A bound caller's tokens withhold node ids and owners from other branches. With `{ themeOnly: true }`, the view for a page's key (`theme:read` alone), it returns only each token's id and values.
- **`analyzeDeviations(scope, input)`**: what `violet-analyze-deviations` reports.
- **`checkInterface(scope, input)`**: what `violet-interface-check` reports.

They refuse a node outside a bound caller's branch as if it did not exist, and throw `NodeNotFoundError` or `TokenDomainError` where the commands fail. `ErrorCodes` gains `INVALID_ANCESTOR`, the code `violet-analyze-deviations` already answered with. The three commands answer as before through the registry. A direct call to a command's `handler` with a bound context now refuses a node outside the bound branch, as the registry does, where before it resolved it.
