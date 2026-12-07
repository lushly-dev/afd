---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Building a tree from token files moves from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), exported from the root, `./worker` and `./engine`:

- **`importTokenTree(scope, input, stamp)`** makes one node per file, parents and includes first, and imports each file's tokens and constraints, as `violet-import-tree` does. The whole plan is checked before any node is made: a node that exists already, a file name that leaves no node id, a token id defined twice or unusable, a value that does not fit the type the node resolves its token with, or includes that would pass the inheritance depth limit is refused with nothing written, as `violet-import-tree` refuses them since [#4525](https://github.com/lushly-dev/afd/issues/4525). It throws `NodeNotFoundError` for a missing node and `TokenDomainError` for a refused file. A bound caller (`scope.bound`) builds only inside its branch: no root node, ids under its node's prefix, parents and includes from its branch, and an omitted parent is its own node. An inheritance cycle or depth limit a bound caller meets in a stored node is told as `CIRCULAR_REFERENCE` without naming a node, as the tree export tells it; the plan's own depth refusal names only the file and the node it would make.
- **`TokenTreeImportInputSchema`** and **`TokenTreeImportSchema`** describe the call, and **`describeTokenTreeImport`** gives its one-line reasoning.

violet-afd's `violet-import-tree` wraps it and answers as before, except for a node-bound key's missing node: a gone bound node, or a parent or include outside the branch, now also carries `retryable: false`, and a node missing when a file's node is made is refused as `Node '<id>' not found` without naming the file, exactly as every other command refuses a missing node. It now calls violet-core's `createNode` and `importTokenFile` instead of the `violet-node-create` and `violet-import-json` handlers.
