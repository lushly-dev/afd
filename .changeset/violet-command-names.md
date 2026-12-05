---
'@lushly-dev/violet-afd': minor
'@lushly-dev/violet-cli': minor
'@lushly-dev/violet-server': minor
'@lushly-dev/violet-core': patch
---

Violet's commands take `violet-<domain>-<action>` names ([#1781](https://github.com/lushly-dev/afd/issues/1781)), for example `node.create` → `violet-node-create`, `tokens.resolve` → `violet-token-resolve`, `export` → `violet-node-export`, `doctor` → `violet-system-doctor` and `apikeys.create` → `violet-key-seed`. `LEGACY_COMMAND_NAMES` lists every old name with its new one, and `canonicalCommandName` resolves one.

- **The old names still work until `@lushly-dev/violet-afd` 0.5.0.** `registry.execute`, the MCP server, `violet call` and the hosted command route run an old name as the renamed command and add a `COMMAND_RENAMED` warning that names the new one, on a failure as well as a success. Listings, `tools/list`, the MCP server's instructions and the generated docs show only the new names. `docs.generate` filters must now be written against the new names (`violet-webhook-*`, not `webhooks.*`).
- **Upgrade a hosted service before the CLI that calls it.** `violet --service` and the generated record workflow send the new names, which a service from before this release does not know; a new service still answers the old names.
- **CLI paths and REST routes do not change.** `violet node create` still works, since CLI paths come from the old dotted names. The REST routes (`POST /api/v1/nodes` and the rest) are separate from command names. A deprecated command's successor `Link` keeps its path (`/api/v1/tokens/compare`).
- **`GET /api/commands` on `violet-server` reports each command's `category`** (`node`, `token` …), which it used to derive from the name's first segment.
- **Breaking for anyone who defines commands:** `CommandDefinition` now requires `expose`. Violet's own commands use `VIOLET_EXPOSE` (palette, agent, MCP, CLI), and the host-only `violet-system-doctor` and `violet-system-validate` use `VIOLET_HOST_EXPOSE` (palette and CLI only). Registering a command under an old name throws.
- **Every exclusion, policy and scope check uses the new name**, so an old name cannot get past one. The host-only commands are refused over HTTP, MCP and the hosted route under their old names as well. `checkCommandAccess` asks of an old name the scopes of the command it names. `violet --service` keeps a key seed on the machine under either name.
- Error suggestions and `violet-core`'s messages and OpenAPI descriptions name the new commands. The audit records written by `violet-import-json` keep `source: "import.json"`.
