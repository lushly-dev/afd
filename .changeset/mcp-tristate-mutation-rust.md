---
"afd-rust": minor
---

### Breaking changes

- **Tri-state `CommandDefinition::mutation` and MCP `readOnlyHint` ([#1741](https://github.com/lushly-dev/afd/issues/1741)):** `CommandDefinition::mutation` is now `Option<bool>` (default `None`), with `with_mutation(bool)`, `as_mutation()`, and `is_mutation()`. Leaving `mutation` unset omits `_meta["mutation"]`, `readOnlyHint`, and `**Mutation:**` in `afd-docs`; setting `Some(false)` advertises `annotations.readOnlyHint = true` and `_meta["mutation"] = false`; setting `Some(true)` advertises `readOnlyHint = false` and `destructiveHint`. Callers reading `cmd.mutation` as `bool` should use `cmd.is_mutation()` or pattern-match `Option<bool>`.
