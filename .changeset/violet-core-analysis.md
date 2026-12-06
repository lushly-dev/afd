---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Violation and health analysis move from violet-afd into a new `@lushly-dev/violet-core/analysis` subpath ([#1781](https://github.com/lushly-dev/afd/issues/1781)), so a host that is not built on AFD can run them. It holds:

- **`analyzeHealth(scope, input)` and `analyzeViolations(scope, input)`.** `scope` is `{ db }`, with an optional `resolutionCache` and `bound`, and `input` is what the `violet-analyze-health` and `violet-analyze-violations` commands take. Each returns the report its command answers with; `analyzeViolations` adds `checked`, the number of nodes checked. They throw `NodeNotFoundError` or `TokenDomainError` where the commands fail.
- **The bound-subtree rules** a key bound to one node follows. Pass `bound: await resolveBoundSubtree(db, nodeId)` and the functions answer as that caller sees the tree: an omitted root is the bound node, a root, baseline or node outside the branch is refused as if it did not exist, and value sources in other branches are not named. `isVisibleSource`, `redactNodeForScope` and the rest are exported for a host's own commands.
- **`selectSubtree`**, `orderDepthFirst`, `daysUntil` and `operationTarget`.

It loads no Node built-in, so it runs in a worker. violet-afd's root, `./commands` and `./worker` still export the same names, and both commands answer as before.
