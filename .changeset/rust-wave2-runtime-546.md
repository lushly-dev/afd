---
"afd-rust": minor
---

### Added

- **`on_command` and `on_error` hooks ([#546](https://github.com/lushly-dev/afd/issues/546)):** `CommandRegistry::set_on_command`, `clear_on_command`, `set_on_error` and `clear_on_error`, with `DispatchError` and `DispatchErrorStage`, matching TypeScript's `onCommand` and `onError`.
- **`CommandRegistry::check_examples(command, schema)` ([#546](https://github.com/lushly-dev/afd/issues/546)):** checks a command's examples against its parameters or a whole schema, returning `RegistryError::InvalidExample` for the first that fails. Registration does not run it, so call it where you want the check.
- **`CommandRegistry::list_by_tags` ([#546](https://github.com/lushly-dev/afd/issues/546)):** filters registered commands by tags with `TagMatch::All` or `TagMatch::Any`, matching TypeScript's `listByTags`.
