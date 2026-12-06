---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Token changes move from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), exported from the root, `./worker` and `./engine`:

- **`addToken`, `overrideToken`, `subtractToken` and `resetToken`**, each `(scope, input, stamp)`. They validate the change as the `violet-token-*` commands do, append the operation and its audit event, and throw `NodeNotFoundError` or `TokenDomainError` where the commands fail (a `ZodError` for malformed input, and a store's own errors, pass through). Each returns the change and the node it was made on. `scope` is `{ db }` with an optional `bound` (from `resolveBoundSubtree`), which keeps the change inside that branch and removes `includes` and `replacedBy` references to sibling or unrelated branches (references to the branch's ancestors stay) from the returned node.
- **`stamp`** is `{ id, now, actor }`. `id` and `now` are functions, called only once the change is valid, in a fixed order (the operation's id, the time, the audit event's id), so a recorded run replays the same ids and times.
- **`previousValue`, `resolvePreviousValue`, `TOKEN_ID_SUGGESTION` and `UNSAFE_VALUE_SUGGESTION`**, which the commands share.

violet-afd's `violet-token-add`, `-override`, `-subtract` and `-reset` wrap them and answer as before. Calling a command's handler directly with a node-bound key now also refuses a node outside the branch (such as a reset to an ancestor above the bound root) as not found, as the registry already did.
