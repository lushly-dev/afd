---
"afd-rust": minor
---

### Added

- **`on_command` and `on_error` hooks ([#546](https://github.com/lushly-dev/afd/issues/546)):** `CommandRegistry::set_on_command`, `clear_on_command`, `set_on_error` and `clear_on_error`, with `DispatchError` and `DispatchErrorStage`, matching TypeScript's `onCommand` and `onError`.
- **`CommandRegistry::check_examples(command, schema)` ([#546](https://github.com/lushly-dev/afd/issues/546)):** validates a command's examples as registration does, returning `Result<(), RegistryError>` (`RegistryError::InvalidExample` on failure) so hosts registering multiple commands as one unit can fail a bad unit before registering any of it.
- **`CommandRegistry::list_by_tags` ([#546](https://github.com/lushly-dev/afd/issues/546)):** filters registered commands by tags with `TagMatch::All` or `TagMatch::Any`, matching TypeScript's `listByTags`.

### Changed

- **Result metadata stamping ([#546](https://github.com/lushly-dev/afd/issues/546)):** `CommandRegistry::execute` stamps `executionTimeMs`, `commandVersion`, `traceId` and `actorKind` on every result the handler returns, as TypeScript's server does, replacing a handler's own `executionTimeMs` and `commandVersion`, and its `traceId` or `actorKind` when the context supplies one; a result a middleware returns without calling `next` is not stamped. `executionTimeMs` comes from two `context.clock()` readings around the handler, which are now on a journal tape: an entry whose handler reads nothing has a tape of those two readings, and the registry reproduces `spec/wire/journal.jsonl` without a stamping middleware. A host that stamped with its own middleware should remove it. A journal recorded by an earlier release replays as `different` (its results lack the stamp, and its tapes lack the two readings, which shifts a handler's clock values), and replaying an entry recorded without a `traceId` through a context or middleware that supplies one also reports `different` because `metadata.traceId` is now stamped: record it again or preserve the recorded `traceId` on the replay context.
- **Examples are validated at registration ([#546](https://github.com/lushly-dev/afd/issues/546)):** `register`, `register_with_schema` and `register_with_schemas` refuse a command whose example input fails its validator with `RegistryError::InvalidExample`: `Example "<title>" for command "<name>" fails schema validation: <issues>`.
