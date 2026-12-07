---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Writing a tree as token files moves from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), exported from the root, `./worker` and `./engine`:

- **`exportTokenTree(scope, input)`** writes every tree, or the subtree under `rootId`, as DTCG files, one per node with only that node's own tokens and constraints, as `violet-export-tree` does. It returns the files and the settings they cannot carry (`dropped`). It throws `TokenDomainError` when a node holds something a file cannot carry: an invalid stored constraint, a value stored before values were checked, or an operation other than an add or override. A bound caller (`scope.bound`) writes its own node's subtree by default, is refused a root outside its branch exactly as a missing one, and gets no include or copy source named outside its branch and its ancestors. An inheritance cycle a bound caller meets is told as `CIRCULAR_REFERENCE`, without naming a node, as the registry already told it.
- **`nodeIdFromFileName`**, **`fileNames`** and **`byCodePoint`** name the files, and **`TokenTreeExportInputSchema`** and **`TokenTreeExportSchema`** describe the call.

violet-afd's `violet-export-tree` wraps it and answers as before. Calling its handler directly with a node-bound key now also refuses a root outside the branch, as the registry already did.
