---
'@lushly-dev/violet-afd': minor
'@lushly-dev/violet-server': minor
---

Violet's own commands are afd-server `defineCommand` definitions ([#1781](https://github.com/lushly-dev/afd/issues/1781)), made by the new `defineVioletCommand` from the options a `CommandDefinition` literal used to take. Those options are now the `CommandOptions` type: a literal typed `CommandDefinition<…>` no longer compiles, so define it with `defineVioletCommand` or type it `CommandOptions<…>`. A definition carries afd's `jsonSchema` (the advertised input schema, unchanged, still Violet's own conversion) and `outputJsonSchema`, and an example is afd's `{ title, input }`, so read `title` where you read `description`. A definition has no `toCommandDefinition`: only Violet's registry runs it, with Violet's context and scope checks. `CommandRegistry.register` still accepts the options and skips `defineCommand`'s checks for them, so a command registered that way behaves as before. `getInputJsonSchema` returns a copy.

`registry.isExposed(name, surface)` reads a command's `expose`, an old name included, with afd-core's defaults for a flag it leaves out. violet-server serves a command over MCP and HTTP only when it offers `mcp`, in place of the fixed `MCP_EXCLUDED_COMMANDS` and `HTTP_EXCLUDED_COMMANDS` sets, which are removed; `isServedOverMcp` and `isServedOverHttp` replace them. The two host-only commands, `violet-system-validate` and `violet-system-doctor`, stay out as before, and so does a command registered without `expose.mcp` set to true.

violet-afd now depends on `@lushly-dev/afd-server`, and imports only its browser-safe `/define` entry. afd-server depends on its own afd-core version, so an application on afd-core 2.x installs a second, 3.x copy for afd-server; violet-afd still uses the application's afd-core.
