---
"@lushly-dev/violet-afd": minor
"@lushly-dev/violet-cli": patch
"@lushly-dev/violet-server": patch
---

Add store-backed API key management for a host that keeps keys (#3716). `violet-key-create` stores a key with the node it is bound to and, for a page's key, its allowed origins, and returns the token once with no hash; `violet-key-list` lists keys, all or those bound to a node or under it, a page at a time, never with a token or hash; `violet-key-revoke` marks a key revoked, and refuses to revoke the key making the call. A host supplies the store as `CommandContext.keys` (`KeyStore`; `createMemoryKeyStore()` for tests) and registers the commands with `registerKeyCommands()`, which `initializeWorkerCore()` now calls.

A host that authenticates callers sets `CommandContext.scope` (`CallScope`: key id, bound node, scopes). The registry refuses a command declared `access: 'root'` with `INSUFFICIENT_SCOPE`, before reading its input, to any caller but the root key (unbound, with the `*` scope), and to a context that sets no scope at all. Every key command, `apikeys.create` and `apikeys.check` included, is root-only. A local host that holds the database passes `LOCAL_ROOT_SCOPE`, as the Violet CLI and `violet-server`'s stdio MCP server now do, so `violet apikeys create`, `violet apikeys check` and their MCP tools work as before; `violet-server`'s HTTP API, whose calls set no scope, now refuses `apikeys.create` and `apikeys.check`. `violet-key-create` refuses the `*` scope: the root key is still made offline with `violet apikeys create` and seeded.
