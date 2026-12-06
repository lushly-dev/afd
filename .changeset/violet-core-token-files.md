---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Token-file import moves from violet-afd into violet-core ([#1781](https://github.com/lushly-dev/afd/issues/1781)), exported from the root, `./worker` and `./engine`:

- **`importTokenFile(scope, input, stamp)`** imports a Style Dictionary or DTCG file into a node, as `violet-import-json` does. Before anything is written, it refuses the whole file for unreadable JSON, a token id defined twice or unusable, a value that cannot reach CSS safely, or (without `merge`) tokens the node already defines. A token the node inherits becomes an override. Each written token draws the time, then its operation's id, then its audit event's id from `stamp`, and `dryRun` writes and draws nothing.
- **`validateTokenFile(scope, input)`** checks a file against a node without writing, as `violet-import-validate` does: that the content reads, that each token id is unique and usable and has a value, and, against the tokens the node itself defines, whether each would add, update or leave one unchanged (a token the node only inherits counts as an add; the import writes it as an override). It returns the report and whether the content could be read. It does not hold values to their types; `importTokenFile` refuses a value that cannot reach CSS safely.
- **`flattenTokenFile`, `findDuplicateTokenIds`, `dtcgTypeToCategory` and `VIOLET_EXTENSION_KEY`** read a file into flat tokens. **`unsafeImportValues` and `importedTokenType`** hold each value to the type its token will have.
- Both functions throw `NodeNotFoundError` for a missing target node, and refuse a node outside a bound caller's branch (`scope.bound`) exactly as a missing one. They throw `TokenDomainError` where the commands fail.

violet-afd's `violet-import-json` and `violet-import-validate` wrap them and answer as before. Calling either handler directly with a node-bound key now also refuses a node outside the branch, as the registry already did. violet-afd's commands now hand violet-core the store, resolution cache and bound branch property by property, so calling a handler directly with a context that defines them as getters works. The registry and tree import still copy the context before a handler runs, as before.
