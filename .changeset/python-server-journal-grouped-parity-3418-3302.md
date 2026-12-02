---
"afd-python": patch
---

### Fixed

- **`journal_context_fields` omits non-JSON values** ([#3418](https://github.com/lushly-dev/afd/issues/3418)): unknown class instances, `set`/`frozenset`, `bytes`/`bytearray`/`memoryview`, non-string dict keys, cycles, non-finite numbers and failing model serializers in a journaled context field are now left out and named in `context_omitted` (aligned with canonical JSON, #1745), instead of serializing a class instance's `repr`, converting a set to a list, or discarding sibling fields. Validated Pydantic models (dumped in JSON mode by alias), dataclasses and enums whose values are JSON are still kept.
- **Grouped tool calls check ambiguity across all known members before context filtering and treat an empty action as missing** ([#3302](https://github.com/lushly-dev/afd/issues/3302)): `select_grouped_call` now matches TypeScript, Rust and C++ by returning `AMBIGUOUS_ACTION` when an action matches commands in different contexts, returning `INVALID_GROUPED_CALL` for `action: ""` on a visible group, and resolving a uniquely matched command for pre-dispatch HTTP scope checks (which also forward `dev.afd/context` from `_meta`).
