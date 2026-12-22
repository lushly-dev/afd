Reader: Deployer.

# Deploy Umbel

This guide covers configuring a workspace (`umbel.toml` version 10), managing plugin write grants, journal modes, hosted authentication, backups, and upgrading from retired configuration or manifest versions.

## Workspace configuration (`config_version = 10`)

Create a workspace with `init` and verify it with `workspace doctor`:

<!-- guide-walk: run -->
```sh
umbel-first-party init ./deploy-ws --plugins memory,context --dry-run
```

`--dry-run` prints the generated `umbel.toml` without writing files.

<!-- guide-walk: run -->
```sh
umbel-first-party init ./deploy-ws --plugins memory,context
umbel-first-party --workspace ./deploy-ws workspace doctor
```

<!-- guide-walk: expect -->
```json
{
  "success": true,
  "data": {
    "healthy": true
  }
}
```

This writes `./deploy-ws/umbel.toml`, and `workspace doctor` confirms `"healthy": true`.

## Plugin grant allow lists

Enabling a plugin in `[plugins] enabled = [...]` grants its read-only capabilities, never its write grants. Every write grant (`content_write`, `documents_write`, `records_write`, `index_write`, `graph_write`, `memory_write`) requires an explicit `allow` list under `[plugins.<id>.grants.<grant>]` (otherwise load fails with `PLUGIN_GRANT_DENIED`):

- Collection-scoped write grants (`content_write`, `documents_write`): `allow = ["<space>/<collection>"]` or `["<space>/*"]`.
- Space-scoped write grants (`records_write`, `index_write`, `graph_write`, `memory_write`): `allow = ["<space>"]` or `["*"]`.

See the [Grants reference](reference/grants.md) for the complete table of all 18 grants.

## Journal modes and host skills

- **Journal:** Umbel writes every command call to `state/journal.jsonl` (and projects mutations to per-space event logs). Sensitive compiled commands declare `journal = { mode = "digest", keep = [...] }` so content never reaches the journal; configure rotation and sync under `[journal]` in `umbel.toml`.
- **Host skills:** Built-in skills (`setup-umbel` and `build-umbel-plugins`) are enabled by default in every space and `auth.mode`. Set `[skills] host = false` in `umbel.toml` to hide them.
- **Metrics:** Pass `--metrics-bind 127.0.0.1:9464` (or `UMBEL_METRICS_BIND`) to `serve` to expose Prometheus metrics at `/metrics` on loopback only.

## Hosted modes (`oauth` and `gateway`)

Local workspaces default to `auth.mode = "none"` (stdio or loopback HTTP with a bearer token in `state/keys/http.token`). For multi-user or network deployments:

- **`auth.mode = "oauth"`:** Verifies OAuth 2.1 JWT access tokens against configured `[auth.issuers.<alias>]` providers (`preset = "better-auth"` or `preset = "entra"`, or explicit RFC 9068 rules) and serves person confirmations over TLS on the person page.
- **`auth.mode = "gateway"`:** Accepts signed assertions from a trusted gateway on `[http]` while serving person confirmations directly on `[http.person]` with its own TLS certificate and origin.
- **No stdio mounts in hosted modes:** Both `oauth` and `gateway` refuse stdio mounted plugins at load with `PLUGIN_MOUNT_UNSANDBOXED` (D262). Use Streamable HTTP mounts (`transport = "http"`) or sandboxed WebAssembly components instead.
- **PostgreSQL backends:** Linux and macOS release binaries include `store-postgres` (Windows archives ship embedded stores only). Run `store certify` before opening a PostgreSQL backend in production (`STORE_BACKEND_UNCERTIFIED`). Upgrading a shared deployment to a release that bumps the `umbel-store-postgres` crate version or peer config digest (such as `tasks` 1.1 in `#4544`) fails closed across mixed peers (`deployment.config`) and stale certificates (`STORE_BACKEND_UNCERTIFIED`): drain and stop existing instances before starting upgraded peers, and rerun `store certify` against the backend.

## Public discovery (`[discovery]`)

Hosted `auth.mode = "oauth"` deployments can opt into two public, unauthenticated discovery routes in `umbel.toml` (D267). Both are **off by default** (returning `404` without CORS headers) and are refused at workspace load in `auth.mode = "none"` and `auth.mode = "gateway"`:

```toml
[discovery]
server_card = true
catalog = true
```

- **MCP Server Card (`<http.path>/server-card`):** Served when `discovery.server_card = true` with `Content-Type: application/mcp-server-card+json` (SEP-2127). Announces `io.github.lushly-dev/umbel`, `AFD Umbel`, the binary's `serverInfo.version`, the repository link, and the `streamable-http` remote (`http.public_url`) with negotiated protocol versions. It never discloses workspace names, spaces, plugins, commands, people, or deployment details.
- **AI Catalog (`/.well-known/ai-catalog.json`):** Served at the origin root when `discovery.catalog = true` (which requires `discovery.server_card = true`) with `Content-Type: application/ai-catalog+json`, `specVersion: "0.9"`, and one entry (`urn:air:lushly-dev:umbel:mcp`) pointing to `<http.public_url>/server-card`.
- **Caching, CORS, and limits:** Both routes answer `GET`, `HEAD`, and `OPTIONS` (`204`) without a bearer token, send `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=3600`, a strong SHA-256 `ETag`, and `304 Not Modified` on a matching `If-None-Match`. Both remain behind TLS, `http.max_body_bytes`, `limits.ip_requests_per_minute`, and `http.allowed_hosts` (`403` without CORS on disallowed hosts). Every other route (`/health`, protected-resource metadata, and `<http.path>`) sends no CORS headers, and `OPTIONS <http.path>` still requires a bearer token.

## Desktop bundle (`.mcpb`)

The release build pipeline builds and validates a deterministic desktop bundle (`umbel-<version>.mcpb`, MCPB manifest version `0.3`, `server.type = "binary"`) containing the universal macOS binary and the Windows executable and a `workspace` directory prompt that runs `umbel-first-party --workspace "${user_config.workspace}" serve --stdio --init-if-empty`.

While upstream [mcpb#294](https://github.com/modelcontextprotocol/mcpb/issues/294) breaks binary servers on macOS, the bundle is built and inspected on every release build (`umbel-release-build.yml`: vendored `0.3` Draft-07 schema validation, `mcpb validate`, and `mcpb info`) as a workflow artifact but is **not** attached to GitHub Releases or listed in `server.json` (D268). Use the platform archives or container image in [Install Umbel](install.md) instead.

## Windows deployment notes

- **Exclude `state/` from real-time antivirus scanning (D225):** Exclude the workspace's `state/` directory in Microsoft Defender or third-party scanners. Every journal append reopens `state/journal.jsonl`; in the D225 measurement with Defender real-time scanning enabled, each open cost a median of 5.7 ms and held `/mcp` throughput near 100 to 150 calls per second.
- **File permissions:** Umbel creates key files, `http.token`, and embedded stores with protected owner-only DACLs (`SYSTEM`, `Administrators`, and the current user), checked by `workspace doctor` (`keys.present` and `stores.memory_modes`).

## Backups and restores

Stop running servers before restoring. Backups never copy key files (`state/keys/*` and each space's `memory.keys`); back up key files separately and place them back before restoring — a restore whose backup holds memory is refused and writes nothing until that space's `memory.keys` is in place (`MEMORY_KEYS_MISSING`, D251). For a single space (including cross-backend embedded/PostgreSQL moves), use `store backup path=<dir>` and `store restore path=<dir>` (`space-archive.v1`). Before the host migrates an embedded SQLite store at open (`store.sqlite3`, `person.sqlite3`), it copies the store beside itself as `<file>.v<old>.pre-migration`; delete those copies once the new version has served.

<!-- guide-walk: run -->
```sh
umbel-first-party --workspace ./deploy-ws workspace backup path=./deploy-backup
```

<!-- guide-walk: expect -->
```json
{
  "success": true
}
```

`workspace backup` copies `state/` (excluding key files) with a SHA-256 manifest into `./deploy-backup`. To restore into an empty target workspace, copy key files into place first and run:

<!-- not-run: destructive restore example targeting an empty replacement workspace -->
```sh
umbel-first-party --workspace ./restored-ws workspace restore path=./deploy-backup
```

This verifies every SHA-256 digest in the backup manifest, refuses leftover `-wal`/`-journal` files, and runs `store check`.

## Upgrading and migrating retired shapes

Umbel reads configuration version `10` and plugin manifest version `9` alone. Older workspaces fail to open with `WORKSPACE_MIGRATION_REQUIRED` and older plugin manifests fail with `MANIFEST_VERSION_RETIRED`.

1. **Workspace migration** (with servers stopped):

<!-- not-run: requires a pre-v10 legacy workspace to migrate -->
```sh
umbel-first-party --workspace ./legacy-ws workspace migrate backup=./pre-migrate-backup
```

This takes a verified backup into `./pre-migrate-backup` (including the old `umbel.toml`) before upgrading `umbel.toml` to version `10` and cursor shapes to `v2.`. Running it a second time is a no-op. `workspace migrate` covers embedded spaces only: move a PostgreSQL space to the embedded store with `store-move` from the older binary first.

2. **Plugin manifest upgrade** (preview first, write with `write=true`):

<!-- not-run: requires a retired v1-v8 plugin manifest to upgrade -->
```sh
umbel-first-party plugin manifest-upgrade path=./my-plugin
umbel-first-party plugin manifest-upgrade path=./my-plugin write=true
```

The first command prints the proposed version `9` manifest without modifying disk; adding `write=true` updates `umbel-plugin.toml`.
