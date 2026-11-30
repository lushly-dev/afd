---
"afd-python": minor
---

### Breaking changes

- **Tri-state `CommandDefinition.mutation` and MCP `readOnlyHint` ([#1741](https://github.com/lushly-dev/afd/issues/1741)):** `CommandDefinition.mutation` is now `bool | None = None` instead of defaulting to `False`. Leaving `mutation` unset omits `_meta["mutation"]`, `readOnlyHint`, and `**Mutation:**` in `afd-docs`; setting `mutation=False` advertises `annotations.readOnlyHint = True` and `_meta["mutation"] = False`; setting `mutation=True` advertises `readOnlyHint = False` and `destructiveHint`. Callers comparing `cmd.mutation is False` for default commands should check `cmd.mutation is None` or `bool(cmd.mutation)`.
