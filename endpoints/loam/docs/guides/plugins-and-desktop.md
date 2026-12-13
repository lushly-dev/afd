# Plugins and desktop bundles

Reader: **Author / Operator**. A `.loam-plugin` archive packages one or more packed Loam apps — and optionally a local engine binary — so a person can install them into `loam-desktop` in managed mode with a single consent prompt and zero hand-edited deployment files.

## 1. Plugin layout and one-way boundary

In this repository, plugins live in `endpoints/loam/plugins/<name>/` and obey a strict one-way boundary enforced by `pnpm check:boundaries`:

- Plugins may import `@lushly-dev/loam-sdk`, `@lushly-dev/loam-manifest`, `@lushly-dev/loam-cli`, and `@lushly-dev/loam-testing`.
- Loam's core packages (`endpoints/loam/packages/`) and reference apps (`endpoints/loam/apps/`) **never** import from `endpoints/loam/plugins/` or hard-code plugin-specific names.

A plugin bundle contains:

- `loam-plugin.toml` (`plugin_manifest_version = 1`) — declares `[plugin]` metadata, `[[apps]]` pointing to packed app directories, and an optional `[engine]` table.
- One or more packed apps produced by `loam app pack <dir> --out <bundle>/apps/<id>`.
- Optional engine binaries under `engines/<target>/` with exact SHA-256 digests in `[engine.artifacts."<target>"]`.

## 2. App-only vs engine-backed plugins

### App-only plugin (no `[engine]`)

An app-only plugin omits `[engine]` and bundles one or more packed `native` or `view` apps (including optional `[[skills]]` directories for desktop `loam-inbound` emission). Mounted apps (`kind = "mounted"`) cannot be packed into an app-only plugin because both `loam plugin check` and `loam-desktop` require each mounted app to match `[engine] mount_app`.

Build, check, and pack an app-only `.loam-plugin` archive from scratch:

<!-- guide-run -->
<!-- guide-expect: "success": true -->
<!-- guide-expect: noteskit.loam-plugin -->
```sh
loam app new noteskit --kind native --dep-spec "link:${LOAM_PACKAGES}/{unit}"
if [ -n "${LOAM_TOOLCHAIN_SETUP:-}" ]; then
  "$LOAM_TOOLCHAIN_SETUP" ./noteskit
else
  pnpm --dir ./noteskit install --offline
fi
pnpm --dir noteskit build
loam app check noteskit
mkdir -p bundle/apps
loam app pack noteskit --out bundle/apps/noteskit

cat <<'EOF' > bundle/loam-plugin.toml
plugin_manifest_version = 1

[plugin]
id = "noteskit"
title = "Notes Kit"
version = "0.1.0"
description = "An app-only desktop plugin bundle."
license = "MIT"

[[apps]]
id = "noteskit"
path = "apps/noteskit"
EOF

loam plugin check bundle
loam plugin pack bundle --out noteskit.loam-plugin
loam plugin check noteskit.loam-plugin
```

### Engine-backed plugin (`[engine]`)

When a plugin ships a local service binary (such as a Rust or Go HTTP MCP engine) paired with a `mounted` app (and optional native or view UI apps), declare `[engine]` in `loam-plugin.toml`:

- `kind = "http-service"`, `mount_app = "<mounted-app-id>"`, `service_mode = "login"`.
- `[engine.artifacts."<target>"]` (`darwin-arm64`, `linux-x64`, `windows-x64`) with `path` and `sha256` verified by both `loam plugin check` and `loam-desktop` at install and startup.
- `[engine.auth]` (`mode = "approver"`): the desktop host pairs non-interactively via `<engine> pair` / `<engine> unpair`, stores credentials in the OS keychain, starts the engine under a stripped environment (`apply_clean_env`), and verifies liveness against `GET /health?nonce=<nonce>` returning an HMAC-SHA-256 `X-Loam-Proof` header.
- `[engine.mount]`: configures `audience`, `labels` (`per-part` or `whole`), `approvals = "shell"`, `tasks = true`, default `expose`, and per-command `[engine.mount.commands."<name>"]` exposure and `preview` definitions.

See `endpoints/loam/plugins/mail/loam-plugin.toml` for a complete worked example pairing a mounted Rust engine (`loam-mail` / `mail`) with a native UI app (`mailapp`) without any change to Loam core.

## 3. Installing into `loam-desktop` and emitted MCP skills

Install a verified `.loam-plugin` archive into your managed desktop profile:

<!-- not-run: requires an installed loam-desktop binary and desktop profile -->
```sh
loam-desktop plugin install noteskit.loam-plugin
```

During install, `loam-desktop`:

1. Verifies archive integrity, manifest schemas, and any engine binary SHA-256 digests.
2. Presents the `host-setup` consent summary disclosing plugin identity, app kinds, and requested grants.
3. Materializes the plugin into the managed profile, generates `skills-index.json` for any validated `[[skills]]` entries (rejecting symlinks, invalid UTF-8, invalid frontmatter, and size/count limits), and restarts the projection cleanly.

When desktop inbound MCP (`loam-desktop mcp` / `loam-inbound`) is enabled, Loam emits its shell skill (`use-loam`) plus every installed plugin's validated `[[skills]]` under `skill://<plugin.id>/<skill-name>/...` (disable emission by setting `"skillsEmit": false` in `desktop-state.json` or `[host] skills = false` in CLI-written desktop deployments).

For desktop SQLite backups, restore, and data directory locations, see [The desktop's store file](desktop-store.md).
