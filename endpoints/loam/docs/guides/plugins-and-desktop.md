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
- `[engine.mount]`: configures `audience`, `labels` (`per-part` or `whole`), `approvals = "shell"`, `tasks = true`, `caller_identity`, default `expose`, and per-command `[engine.mount.commands."<name>"]` exposure and `preview` definitions.

#### Telling the engine who is calling (`caller_identity`)

An engine that keeps records per person, or per app, can ask to be told who each call is from:

```toml
[engine.mount]
caller_identity = ["account", "calling-app"]
```

Name either value or both, each once; the order means nothing. Left out, the engine gets exactly the request it got before. The person sees what it asks for when they install the plugin, and again on any update that adds or removes a value. An engine set up by hand takes the same key on its instance in `loam.deployment.toml`, in `deployment_version = 5` only. A hosted deployment takes `account` alone and refuses `calling-app`: only the page says which app is asking there, and the server can't check it.

| Value | `_meta` key | What it holds |
|---|---|---|
| `account` | `dev.loam/account` | `{ "state": "signed-in", "id": "acct_<32 hex>", "source": "provider" }` or `{ "state": "signed-out" }` |
| `calling-app` | `dev.loam/callingApp` | `{ "kind": "app", "app": "tasks", "instance": "tasks" }` or `{ "kind": "shell" }` |

- **Where they come.** Command calls and task starts carry both, and a view's resource subscription carries the account. Discovery and task polling carry neither, so never serve one account's content from an address someone could guess.
- **A missing value means unknown, not signed out.** Keep the workspace and project behaviour, and refuse what is private to an account.
- **The ID is random**, one per person and engine. It stays the same after signing out and in, and when the plugin is updated. Another plugin's engine or another deployment gets a different one, and so does another computer unless both use the same hosted server. It holds no name or email. An agent counts as the person it acts for. For an engine set up by hand, the ID belongs to the instance: give another engine another instance name.
- **Don't return the ID** in a result, a page or a log. Loam shows it nowhere itself, but it shows and records what your commands answer.
- **`source: "local"`** is a label the person typed, not a verified identity. You may keep local accounts' records apart, but don't describe that as protection between people who share a computer.
- **The calling app is a label.** Never use it to decide what is allowed. `shell` means that no app made the call: it covers a person in Loam, the copilot and an outside agent. `dev.loam/callerKind` says whether it was an agent or a person.
- **A page or app that sets either value itself** is refused.
- **Records from before** have no account. Never give them to the first account that appears.
- **On a hosted deployment** the server adds the account from the person's own sign-in session and keeps the IDs in its own store. `source` is always `provider`, and `dev.loam/callingApp` is always missing. Deleting the account deletes its IDs, but the engine isn't told.
- **If Loam can't read its record of the ID**, it refuses the call with `MOUNT_ACCOUNT_UNAVAILABLE`, which can be retried, and the engine sees nothing.

**Say this in the plugin's release notes.** A Loam older than this key can't read a manifest that has it. It refuses to install the bundle. What happens if a person installs it and then goes back to an older Loam depends on that Loam:

- **One that has [#5670](https://github.com/lushly-dev/afd/issues/5670)** leaves out only the plugin it can't read. Loam → Plugins… and `loam-desktop plugin list` name it and say why. Its engine is stopped and never run, and its other data is kept: settings, keys, experiment choices and which app was open. Nothing can be installed or upgraded until the plugin can be read again. If Loam can't confirm that the engine stopped, the Plugins window and the startup log say that it may still be running.
- **One from before that** starts with every plugin, mount and model provider turned off. Two things are lost: which app was open, and any experiment someone turned on or off in a plugin's app, which must be set again.

Either way no plugin or record is deleted, and updating Loam again brings the plugins back with their settings and the same account IDs. While the older Loam runs, its own workspace export includes the account IDs, because it does not know to leave them out. If the engine is still useful without an account, you may also offer a bundle without the key, under its own version number.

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

An agent connected this way starts in the workspace. It says once which project it works in, with `connection-project-set`, and its later calls on that connection run there. After Loam reloads or restarts, a call that names no scope of its own is refused until the agent chooses again. Each `afd call` is a new connection, so it starts in the workspace: use `afd shell`, or name the scope on each call with `--meta`.

To see which project each connected agent works in, choose **Agents** in the title bar, then the tab beside Copilot. It has the agent's name, or says Outside agents. You cannot move an agent from there. If one has no project, ask it, in its own window, to choose one or to work in the workspace. An agent that you closed stays in the list until Loam reloads, and "Last used" tells you which are old. After a reload, an agent is listed again once it calls.

For desktop SQLite backups, restore, and data directory locations, see [The desktop's store file](desktop-store.md).
