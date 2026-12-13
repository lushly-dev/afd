Reader: Author.

# Connectors

A connector bridges an external system (files, issue trackers, wikis, APIs) with Umbel. Two connector patterns work today; a dedicated connector contract (open decision O1) is reserved for a later phase.

## Pattern 1: Compiled connector (writes into Umbel stores)

A compiled connector is a `kind = "compiled"` plugin linked into your own `umbel-<id>` host binary (see [Compiled plugins](compiled-plugins.md)). Modeled on the first-party `sources` plugin (`plugins/sources-filesystem`), it declares:

- `content` — read collection metadata and source files (when syncing local collections).
- `documents_write` — insert, update, and delete documents in allowed `<space>/<collection>` targets.
- `records_write` — keep sync cursors, hashes, and connector bookkeeping records in allowed `<space>` targets.

Because compiled plugins are trusted Rust code running in-process, a compiled connector can use standard Rust crates to reach external systems when needed. There is no host-enforced network or secret declaration yet: `http` and `secrets` stay reserved (`PLUGIN_GRANT_UNAVAILABLE`), so credentials and network policy are managed by your host process environment and deployment configuration.

Deployers grant write access explicitly per instance in `umbel.toml`:

```toml
[plugins.myconnector]
source = "compiled:myconnector"

[plugins.myconnector.grants.documents_write]
allow = ["main/docs"]

[plugins.myconnector.grants.records_write]
allow = ["main"]
```

## Pattern 2: Mounted connector (live MCP server)

A mounted connector wraps an existing MCP server in live mode (`kind = "mounted"` — see [Mounted MCP servers](mounted-servers.md)). The mounted server talks directly to its external system on each tool call and writes nothing into Umbel's document, index, graph, or memory stores.

- Local deployments may use stdio or Streamable HTTP mounts.
- Hosted deployments (`auth.mode = "oauth"` or `"gateway"`) must use Streamable HTTP mounts (`transport = "http"`), because stdio mounts are refused with `PLUGIN_MOUNT_UNSANDBOXED`.

## Current gap and reserved seams

- **No component connectors in protocol 1:** WebAssembly components (`kind = "component"`) have neither store grants nor network/secrets grants, so a component cannot sync external systems into Umbel stores.
- **Reserved manifest key and grants:** The top-level `connectors` manifest key and the `http` and `secrets` grants remain reserved and refused until open decision O1 defines the federation and connector contract. See the [Grants reference](reference/grants.md) and [Manifest reference](reference/manifest.md).
