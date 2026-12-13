Reader: Author.

# Mounted MCP servers

A mounted plugin wraps an existing Model Context Protocol (MCP) server — over stdio (local child process) or Streamable HTTP — and exposes its tools inside Umbel under a single command prefix. Mounted plugins declare no grants (`[[grants]]` is forbidden).

## Security model and hosted refusal

- **Stdio mounts are not OS-sandboxed (D205):** Umbel clears the child process's environment (passing only `PATH`, `SystemRoot` on Windows, and declared `env`), refuses working directories or paths under `state/`, closes extra file descriptors on Unix, and forwards no caller credentials. However, the child process still runs as the host OS user and can read any file that user can read (including `state/keys/` and every space) until OS sandboxing lands.
- **Refused in hosted modes (D262):** `auth.mode = "oauth"` and `auth.mode = "gateway"` refuse stdio mounts at load and in `plugin check` with `PLUGIN_MOUNT_UNSANDBOXED`. In hosted deployments, use a Streamable HTTP mount (`transport = "http"`) or a sandboxed WebAssembly component instead.

## Scaffold and build a starter stdio mount

`plugin new kind=mounted` scaffolds an `umbel-plugin.toml` with `[mount]` and a starter Rust MCP server using `umbel_sdk::serve_mounted`:

<!-- guide-walk: run -->
```sh
umbel-first-party plugin new kind=mounted id=bridge dir=./bridge
(cd ./bridge && cargo build --release && mkdir -p bin && cp target/release/bridge-mcp bin/bridge-mcp)
```

This scaffolds `./bridge`, builds the starter stdio MCP server, and places the binary at `bin/bridge-mcp` where `umbel-plugin.toml` expects it.

## Tool renaming and `[[mount.tools]]`

Every tool the mounted server advertises is exposed as `<mount.prefix>-<tool>` (unless the tool name already starts with `<mount.prefix>-`). By default, every mounted tool has effect `external` (treated as a mutation that writes an event). Declare read-only tools as `effects = ["inspect"]` under `[[mount.tools]]` in `umbel-plugin.toml`, or exclude tools that cannot be safely named or checked (`PLUGIN_TOOL_UNNAMEABLE`, `PLUGIN_TOOL_SCHEMA_UNSUPPORTED`).

## Validate with `plugin check` and `spawn=true`

By default, `plugin check` validates `umbel-plugin.toml` without starting the mounted program. Pass `spawn=true` to start the server, list its tools, verify naming and schemas, and run the `description-injection` check:

<!-- guide-walk: run -->
```sh
umbel-first-party plugin check path=./bridge
umbel-first-party plugin check path=./bridge spawn=true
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

The first command validates the manifest without launching code; the second spawns `bin/bridge-mcp`, inspects its tools, and confirms `"healthy": true`.

## Enable and call locally

Place the mounted plugin under `<workspace>/plugins/<id>` (or set `source = "<relative-path>"` in `umbel.toml`) and enable it in a local (`auth.mode = "none"`) workspace:

<!-- guide-walk: run -->
```sh
umbel-first-party init ./mount-ws
mkdir -p ./mount-ws/plugins
cp -R ./bridge ./mount-ws/plugins/bridge
cat <<'EOF' >> ./mount-ws/umbel.toml

[plugins]
enabled = ["bridge"]
EOF
umbel-first-party --workspace ./mount-ws call bridge-hello '{"name": "Ada"}'
```

<!-- guide-walk: expect -->
```json
{
  "success": true
}
```

The host starts `bin/bridge-mcp` over stdio and routes `bridge-hello` to the mounted server.

## Streamable HTTP mounts (hosted-safe)

To mount a remote or sidecar Streamable HTTP MCP server (including in `auth.mode = "oauth"` or `"gateway"`), set `transport = "http"` (and optional `bearer = "none" | "optional" | "required"`) under `[mount]` in `umbel-plugin.toml`, and configure the endpoint `url` (and `bearer_env` when needed) under `[plugins.<id>.mount]` in `umbel.toml`. See the [Manifest reference](reference/manifest.md#mount) for all `[mount]` fields.
