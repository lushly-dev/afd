---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Node creation and constraint setting move from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), exported from the root, `./worker` and `./engine`:

- **`createNode(scope, input, stamp)`** creates a node as `violet-node-create` does: it makes the id from the name when none is given, refuses an existing id, a missing parent or include, and an unusable deprecation plan, and writes the node with its audit event, drawing the time, then the event's id. It returns the node and any warnings about its plan. A bound caller (`scope.bound`) names only nodes of its branch as parent, includes and replacement, each refused as a missing node otherwise, creates under its own node when no parent is given, and makes ids under its node's prefix (`client-a.web`).
- **`checkDeprecationPlan(db, nodeId, plan)`** throws for a replacement that is the node itself or does not exist, and returns warnings for a sunset with no replacement or a deprecated replacement.
- **`setConstraints(scope, input, stamp)`** replaces a node's constraints, or merges them by id with `merge`, as `violet-constraint-set` does, after **`findDuplicateConstraintIds`** and **`validateConstraintSemantics`**. The constraints and their audit event are written in one transaction, drawing the event's id, then the time. A failed write throws `INTERNAL_ERROR` with the store's error as its `cause`. A bound caller is refused a node outside its branch exactly as a missing one.
- **`generateNodeId`**, **`NodeCreateInputSchema`** and **`ConstraintSetInputSchema`** come with them, and `./analysis` gains the bound node-id namespace: **`boundNodeIdPrefix`**, **`BOUND_NODE_ID_SEPARATOR`** and **`assertInBoundNamespace`**. `ErrorCodes` gains `DUPLICATE_CONSTRAINT_ID`, which `violet-constraint-set` already returned, and `TokenDomainError` takes an optional `retryable`.

violet-afd's `violet-node-create` and `violet-constraint-set` wrap them and answer as before. Calling `violet-constraint-set`'s handler directly with a node-bound key now also refuses a node outside the branch, as the registry already did, and `violet-node-create`'s does the same for a parent, include or replacement outside it.
