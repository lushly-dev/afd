Reader: Author and deployer.

# Umbel guides

AFD Umbel is an empty host for capability plugins, reachable over MCP and as a CLI. Spaces isolate knowledge bases and stores by default; every capability arrives as a plugin with an explicit manifest and grant list.

## Choose a plugin kind

Pick the smallest kind that fits your capability:

| Kind | Runs as | Isolation | Use when |
| --- | --- | --- | --- |
| `component` | Rust compiled to `wasm32-wasip2` | Wasmtime sandbox (fuel, memory and time limits; no files or network) | Default for new plugins that only need `config`, `log`, `packs`, `events`, `clock` or `random` |
| `compiled` | Rust crate linked into your own `umbel-<id>` host binary | Trusted host code (grants are a declaration and allow-list policy, not a sandbox) | You need store grants (`content`, `documents`, `records`, `index`, `graph`, `memory`) or a compiled connector |
| `mounted` | External stdio or Streamable HTTP MCP server | Separate process (not OS-sandboxed for stdio; refused in hosted modes) or remote HTTP server | You are wrapping an existing MCP server |
| `pack` | Static files (`pack.toml`, data, templates, prompts, `SKILL.md`) | No executable code | You only ship reusable packs or agent skills |

## Reading order

1. [Install Umbel](install.md) — download, verify checksums and attestations, initialize a workspace and verify with `workspace doctor`.
2. [Quickstart](quickstart.md) — build, check, enable and call a WebAssembly component plugin from an empty directory.
3. Author guides by plugin kind:
   - [Component plugins](component-plugins.md) — WIT world `umbel:plugin/plugin@1.1.0`, `umbel-sdk`, `umbel_sdk::testing`, budgets and other languages.
   - [Compiled plugins](compiled-plugins.md) — the `Plugin` trait, store grants, your `umbel-<id>` host binary and `TestHost`.
   - [Mounted MCP servers](mounted-servers.md) — wrapping stdio and HTTP servers, renaming tools, `plugin check spawn=true` and hosted refusals.
   - [Packs and skills](packs-and-skills.md) — pack structure, per-space overrides, skill naming, delivery paths and host skills.
   - [Connectors](connectors.md) — compiled and mounted connector patterns and current protocol limits.
4. [Deploy Umbel](deploy.md) — workspace configuration, grant allow lists, journal modes, hosted OAuth/gateway auth, backups and migrations.
5. Generated references (kept in step with the binary):
   - [Manifest reference](reference/manifest.md)
   - [Grants reference](reference/grants.md)
   - [Error codes reference](reference/errors.md)
