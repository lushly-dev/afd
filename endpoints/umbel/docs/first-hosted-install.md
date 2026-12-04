# Guide: first hosted Umbel install on one machine

| Field | Value |
| --- | --- |
| Serves | A deployer taking one Linux machine from nothing to a small team signed in to one hosted Umbel instance on the embedded store |
| Issue | [#3626](https://github.com/lushly-dev/afd/issues/3626) (Track G of the [first hosted install plan](first-hosted-install-plan.md#track-g-the-guide), epic [#3622](https://github.com/lushly-dev/afd/issues/3622)) |
| Stage | **Step G1 (against a build from source):** items 1, 2, 5, 6 and 8 written and run against `umbel-first-party` built from `main` at `2213fc75d` on `2026-12-01`. Items 3, 4, 7 and 9 — and every live-provider check — are marked **not yet run** and wait for step G2 (after R3, I2 and provider F5; auth profiles step U4 has landed) |
| Read first | [Phase 5 specification](phases/5-auth-hosted/spec.md) (sections 5, 6.1, 6.2), [First hosted install plan](first-hosted-install-plan.md), [First hosted release specification](first-hosted-release.spec.md) (R1), [Ideas plugin specification](plugins/ideas/spec.md) (sections 9 and 11.4, I1) |

## Verification status (2026-12-01, step G1)

All non-provider commands in sections 1, 2, 5, 6 and 8 were executed on `2026-12-01` against a debug build of `umbel-first-party` compiled from `main` (`2213fc75d`, `cargo build --locked -p umbel-first-party --bin umbel-first-party`, Rust `1.100.0`, Linux `x86_64`), with `umask 077` and mode-`0700` workspace directories. Deployers building from source for production use `--release` (or `cargo install --locked --path endpoints/umbel/first-party`). Temporary directory paths in quoted output are shortened to `<workspace>` and `<tls>` only where the path was an ephemeral `mktemp` directory; compact doctor excerpts in sections 2 and 5 are formatted directly from the `error.details.checks` JSON emitted by `workspace doctor` with verbatim `id`, `status`, `message` and `suggestion` fields.

**Not yet run in G1 (left to step G2):**

- Downloading and verifying a released binary or container image (section 1 / section 7, waits for R3).
- Starting `umbel-first-party serve --http` against live HTTPS traffic (checked via `serve --help` in G1; live run waits for G2 and provider F5).
- Configuring a live sign-in provider preset (`better-auth` or `entra`) and passing `auth.issuers`, `auth.subjects`, `auth.person` and U4's `auth.provider` checks (section 3 and section 5, waits for provider F5).
- End-to-end two-person team login and review on a hosted Ideas configuration (section 4, waits for I2 and R3).
- Upgrading an existing hosted workspace to a later release candidate (section 7, waits for R2 and R3).
- Verifying a previously affirmed local wording under `verifiedOnly` after moving to hosted mode (unit-tested in `src/plugins/record_services.rs:959-970`; live hosted check left to G2).
- Registering and connecting an MCP harness end to end (section 9, waits for R3 and provider F5).

---

## 1. What the machine needs

A single-machine hosted deployment runs one or more `umbel-first-party serve --http` processes on one Linux host over the embedded SQLite + Tantivy store ([phase 5 specification, 6.2](phases/5-auth-hosted/spec.md#62-topology)).

- **Local filesystem for `state/`.** Place the workspace on a local disk (`ext4`, `xfs`, `btrfs`, `apfs`, etc.). Umbel's shared state stores (`state/shared/*.sqlite3`) run SQLite in WAL mode shared through memory across processes on one machine (D29). `workspace doctor`'s `auth.shared` check inspects the filesystem with `statfs` and **fails** on network or FUSE filesystems (NFS, SMB/CIFS/SMB2, 9P, Ceph, Lustre, GFS2, OCFS2, AFS, Coda, NCP, FUSE).
- **Private directory permissions.** Create the workspace and key directories owned by the service user with mode `0700` (`chmod 700`). Keys (`state/keys/*`, TLS private keys, `state/spaces/<space>/store/memory.keys`) must be mode `0600`.
- **An HTTPS address.** Hosted mode (`auth.mode = "oauth"` or `"gateway"`) requires an absolute `https://` `http.public_url` whose host is listed in `http.allowed_hosts` and whose path matches `http.path` (default `/mcp`).
- **Binary (step G1: build from source).** Until the first preview release ships (step R3, [#3625](https://github.com/lushly-dev/afd/issues/3625)), build and install `umbel-first-party` from a checkout of this repository with the pinned Rust toolchain (`endpoints/umbel/rust-toolchain.toml`):

```sh
cargo install --locked --path endpoints/umbel/first-party
# Or build without installing and put target/release on PATH:
# (cd endpoints/umbel && cargo build --locked --release -p umbel-first-party --bin umbel-first-party)
# export PATH="$PWD/endpoints/umbel/target/release:$PATH"
umbel-first-party --version
```

Observed on `2026-12-01` (debug build `endpoints/umbel/target/debug/umbel-first-party --version` at `2213fc75d`):

```text
umbel 0.1.0
```

Initialize a fresh workspace directory on the local disk:

```sh
mkdir -p /srv/umbel && chmod 700 /srv/umbel
umbel-first-party init /srv/umbel
umbel-first-party --workspace /srv/umbel workspace doctor
```

Observed `init` output (`2026-12-01`):

```json
{
  "data": {
    "config": "<workspace>/local/umbel.toml",
    "name": "local",
    "spaces": [
      "main"
    ],
    "workspace": "<workspace>/local/"
  },
  "success": true
}
```

Observed `workspace doctor` summary on the freshly initialized local workspace (`2026-12-01`): exited `0` with `"healthy": true` across all 41 local checks (`workspace.found`, `config.parse` reporting `"umbel.toml is configuration version 9"`, `state.writable`, `state.lock`, `keys.present`, `journal.readable`, `events.consistent`, `http.config`, `mcp.surface`, `cli.verbs`, and store/plugin checks).

Note the argument order (`F-1`): `--workspace <DIR>` and `--format <json|text>` go **before** the verb (`init`, `serve`, `workspace`, `store`, `call`).

---

## 2. TLS and reverse-proxy topology

Phase 5 supports two single-machine TLS layouts ([phase 5 specification, 6.2](phases/5-auth-hosted/spec.md#62-topology)). Pick one:

### Option A: In-process TLS (required for non-loopback binds, bound tokens, or non-loopback gateways)

Umbel terminates TLS 1.2 and 1.3 directly with `tokio-rustls` (`aws-lc-rs`). Use this whenever `http.bind` is non-loopback (including when a reverse proxy sits on another host), when `auth.require_bound_tokens = true`, or when a gateway connects from another host.

For **bearer-token OAuth** (no client certificates):

```toml
[http]
bind = "0.0.0.0:8443"
public_url = "https://umbel.example.test/mcp"
allowed_hosts = ["umbel.example.test"]

[http.tls]
cert = "/etc/umbel/tls/server.crt"
key = "/etc/umbel/tls/server.key"
client_auth = "none"
```

- **Certificate-bound tokens (`auth.require_bound_tokens = true`):** `src/workspace/hosted.rs::check_channel` refuses `client_auth = "none"`; set `client_auth = "ca"` (with `client_ca = "/etc/umbel/tls/client-ca.pem"`) or `client_auth = "any"`.
- **Non-loopback gateway (`auth.mode = "gateway"`):** `check_channel` requires `client_auth = "ca"`, `client_ca = "/etc/umbel/tls/gateway-ca.pem"`, and `[auth.gateway] client_cert_sha256 = ["<sha256-of-gateway-cert>"]`.

Keep the private key readable only by the Umbel user (`chmod 600 /etc/umbel/tls/server.key`) and certificates/CAs not writable by group or other (`chmod 644 /etc/umbel/tls/server.crt`).

Observed `auth.tls` check from `workspace doctor` JSON (`2026-12-01`, bearer-token OAuth config above):

```text
auth.tls [pass]: [http.tls] on 0.0.0.0:8443: every certificate is valid for more than 14 days, and the files are this user's, the key readable by its owner only (client_auth = "none")
```

### Option B: TLS-terminating reverse proxy on the same host

Run Caddy, nginx or another TLS-terminating proxy on the **same machine**, forwarding HTTPS traffic for `https://umbel.example.test` to Umbel on a loopback bind with no `[http.tls]` section:

```toml
[http]
bind = "127.0.0.1:7410"
public_url = "https://umbel.example.test/mcp"
allowed_hosts = ["umbel.example.test"]
```

- The proxy must forward the original `Host` header (`umbel.example.test`) and preserve `/mcp` and the person-page routes mounted beside it.
- Do **not** put `127.0.0.1` in `http.trusted_proxies`: `auth.trusted_proxies` warns that any local process could spoof a client IP over loopback. Leave `http.trusted_proxies` unset unless a non-loopback proxy sends PROXY protocol v2 headers. The per-token rate limit still isolates each authenticated caller independently.
- `/health` responds `{"status":"ok"}` without authentication in hosted modes (for proxy health probes).

Observed checks from `workspace doctor` JSON for Option B (`2026-12-01`):

```text
auth.public_url [pass]: http.public_url https://umbel.example.test/mcp is https, its host allowed, its path http.path
auth.tls [pass]: http.bind 127.0.0.1:7410 is loopback without [http.tls]: a TLS-terminating proxy on this host must forward to it, and a proxy on another host needs a non-loopback bind with [http.tls]
auth.trusted_proxies [pass]: http.trusted_proxies is not set: the per-IP limit keys on each connection's own peer address, so a proxy on this host is one peer; the per-token limit still keeps each verified caller's budget its own
```

Start the server once configuration and `workspace doctor` pass:

```sh
umbel-first-party --workspace /srv/umbel serve --http
```

Observed `umbel-first-party serve --help` (`2026-12-01`; live HTTPS serving against a real provider is left to step G2):

```text
Serve MCP over stdio or Streamable HTTP

Usage: umbel-first-party serve [OPTIONS]

Options:
      --stdio                Serve over stdio
      --workspace <DIR>      The workspace directory (else UMBEL_WORKSPACE, else the nearest umbel.toml upward)
      --http                 Serve over Streamable HTTP on a loopback address
      --bind <ADDR>          The loopback address to bind (overrides http.bind and UMBEL_HTTP_BIND)
      --log <FILTER>         A tracing filter for stderr (else UMBEL_LOG, else log.level)
      --person-bind <ADDR>   The person page's own listener in mode gateway (overrides http.person.bind and UMBEL_HTTP_PERSON_BIND)
      --print-token          Print the bearer token once on stdout
      --metrics-bind <ADDR>  Serve metrics per command (Prometheus text) at /metrics on this loopback address, with either transport (overrides UMBEL_METRICS_BIND; off by default)
  -h, --help                 Print help
```

---

## 3. Sign-in provider and `[auth]` *(not yet run — left to step G2)*

This section will show complete `[auth]` configuration using the deployer-chosen provider preset (Better Auth or Microsoft Entra ID per [auth profiles](phases/5-auth-hosted/auth-profiles.spec.md) and owner decision F5 / [D234](decisions.md)). It waits for the first release R3 (`#3625`); auth profiles step U4 (`#3624`), which adds the presets' doctor notes, has landed.

Until G2 lands, configure `config_version = 9` per the [phase 5 specification, section 2.2](phases/5-auth-hosted/spec.md#22-workspace-configuration-version-5-d107). Note that `umbel-first-party init` writes `[principal] on_behalf_of = "local"`: hosted validation (`check_hosted`) requires a namespaced `principal.local_id = "<ns>/<id>"` and refuses any unnamespaced `principal.on_behalf_of`, so replace `[principal]` with `local_id = "team/operator"` (removing `on_behalf_of` or namespacing it), then add `[auth] mode = "oauth"`, `[auth.namespaces.<ns>]`, `[auth.issuers.<alias>]` (`issuer`, `namespace`, `access_tokens = true`), `[auth.namespaces.<ns>.person]` (for person-gated commands), and `[mcp] confirmations = "require-human"`.

---

## 4. Spaces, people, readers and scopes for a team *(not yet run — left to step G2)*

This section will show the exact multi-person team configuration proven by step I2 (`#3627`) — one space per person with `person` set to them, colleagues in `readers`, `default_access = "space"`, host writer restriction (if I1b is approved), `verified_levels` per provider rule, and per-space OAuth scopes. See the design amendment in [Ideas specification, section 11.4](plugins/ideas/spec.md#several-people-on-one-hosted-instance-step-i1).

---

## 5. `workspace doctor` and every `auth.*` failure

Run the doctor as the local operator user (in hosted modes, `workspace-doctor` is operator-only and CLI-only):

```sh
umbel-first-party --workspace /srv/umbel workspace doctor
```

When healthy, the command exits `0` with `data.healthy = true` and checks in `data.checks`. When any check fails, it exits `1` with `error.code = "WORKSPACE_UNHEALTHY"` and every check in `error.details.checks`.

### Observed hosted run without a live provider (`2026-12-01`)

Against a valid `config_version = 9` hosted configuration (`auth.mode = "oauth"`, in-process TLS on `0.0.0.0:8443`, `[principal]` `local_id = "team/ada"`, `[principal.equivalents]`, `mcp.confirmations = "require-human"`, placeholder issuer `https://idp.invalid`), all 14 hosted `auth.*` checks ran (formatted from `error.details.checks`; observed before step U4 added `auth.provider`, the fifteenth):

```text
auth.mode            [pass]: auth.mode is "oauth" with 1 token issuer(s) (idp)
auth.public_url      [pass]: http.public_url https://umbel.example.test/mcp is https, its host allowed, its path http.path
auth.tls             [pass]: [http.tls] on 0.0.0.0:8443: every certificate is valid for more than 14 days, and the files are this user's, the key readable by its owner only (client_auth = "none")
auth.trusted_proxies [pass]: http.trusted_proxies is not set: the per-IP limit keys on each connection's own peer address, so a proxy on this host is one peer; the per-token limit still keeps each verified caller's budget its own
auth.ca_files        [pass]: No issuer names a ca_file: every issuer is reached through the platform's roots
auth.issuers         [fail]: idp: its metadata cannot be reached: the connection, TLS or the time limit failed (unreachable)
auth.subjects        [fail]: idp: whether its sub is public cannot be confirmed, since its metadata cannot be read: its metadata cannot be reached: the connection, TLS or the time limit failed (unreachable)
auth.services        [warn]: idp set(s) neither services.clients nor services.claim, so only sub == client_id marks a service token there, and an app-only token marked only by a claim maps to a person
auth.principals      [pass]: principal.local_id is namespaced and each of the 1 principal entries is one a namespace or [principal.equivalents] produces
auth.person          [pass]: No namespace has a person login
auth.person_listener [pass]: [http.person] is not set: mode oauth serves the person page beside the MCP path, at http.public_url
auth.secrets         [pass]: No secret variable is named
auth.shared          [pass]: state/shared/ is writable and on a local file system
auth.confirmations   [pass]: mcp.confirmations is "require-human": it governs only ordinary confirm_prompt commands, never a person-gated one
```

### Observed deliberate failures (`2026-12-01`)

Setting `chmod 644` on the TLS private key and setting `mcp.confirmations = "enforce"` produced (from `error.details.checks`):

```text
auth.tls [fail]: http.tls.key: <tls>/server.key is readable or writable by group or other (mode 644)
  suggestion: Serve a non-loopback bind with [http.tls]; renew a certificate before it expires; run chmod 600 on the key and chmod go-w on the certificate, CA and key set files; pin the gateway's public keys, each with its kid and alg.

auth.confirmations [fail]: mcp.confirmations is "enforce": a caller's own confirm: true would proceed, which proves no person
  suggestion: Set mcp.confirmations = "require-human" in a hosted mode (section 6.1).
```

### What each `auth.*` check means in practice

| Check | Fails or warns when | How to fix |
| --- | --- | --- |
| `auth.mode` | `auth.mode = "oauth"` with no issuer accepting access tokens, or `"gateway"` without `[auth.gateway]` | Declare at least one `[auth.issuers.<alias>]` with `access_tokens = true` (or `[auth.gateway]`) |
| `auth.public_url` | `http.public_url` is not `https://`, its host is not in `http.allowed_hosts`, its path differs from `http.path`, or it has a query/fragment | Set `http.public_url = "https://<host>/mcp"` and list `<host>` in `http.allowed_hosts` |
| `auth.tls` | Non-loopback bind without `[http.tls]`; key readable by group/other; cert/CA writable by group/other; cert expired (fail) or expiring within 14 days (warn) | Use `chmod 600` on keys, `chmod go-w` on certs/CAs, renew certs before 14 days, or bind `127.0.0.1` behind a same-host TLS proxy |
| `auth.trusted_proxies` | Lists a loopback IP (any local process can spoof peer IP) or a non-loopback IP while bound to loopback (warn) | Leave `http.trusted_proxies` unset on single-host setups; list only dedicated non-loopback PROXY-v2 proxies |
| `auth.ca_files` | An issuer's `ca_file` is missing, unreadable, invalid PEM, expired, or writable by group/other | Point `ca_file` at a valid root PEM owned by the service user with `chmod go-w` |
| `auth.issuers` | Provider OIDC/OAuth discovery metadata or JWKS cannot be reached over HTTPS without redirects, returned `issuer` mismatches config, JWKS lacks usable signing keys (`kid`) or matching `algorithms`, or introspection endpoint/credentials fail *(passing run left to G2)* | Verify exact `issuer` URL, outbound HTTPS connectivity, `ca_file`, provider signing `algorithms` / JWKS `kid`s, and introspection client credentials |
| `auth.provider` | An issuer names a provisional preset (both `better-auth` and `entra` are, until confirmed against a real deployment), reads `scope` while `auth.scope_qualifier` is set, or has an `audience` other than `http.public_url` (each a warning; it never fails). It also notes each value a preset filled and the provider-side settings Umbel cannot see *(live run left to G2)* | Work through the checklist it prints at the provider; see the [auth profiles specification](phases/5-auth-hosted/auth-profiles.spec.md), section 7 |
| `auth.subjects` | Issuer uses `sub` while provider's `subject_types_supported` omits `public` (or metadata unreachable) *(passing run left to G2)* | Configure provider for public subjects or set `subject_claim` to a stable public claim (such as `oid`) |
| `auth.services` | Token issuer declares neither `services.clients` nor `services.claim` (warn) | Set `services = { clients = [...] }` or `services.claim = { name = "...", value = "..." }` so app-only tokens do not map to humans |
| `auth.principals` | `principal.local_id` is not namespaced (`<ns>/<id>`), or a `readers`/approver/group member entry cannot be produced by any namespace or `[principal.equivalents]` | Namespace `principal.local_id` (`team/operator`) and map legacy local principals via `[principal.equivalents]` |
| `auth.person` | A namespace's person login without a declared assurance rule lacks valid `acr_values`/`uv_amr`, pairs `mfa` with a non-phishing-resistant `acr`, or provider `claims_supported` omits `acr`/`amr` (a warning where the login sets `claims_supported_check = "warn"`, as `entra` does) *(passing run left to G2); warns once per declared assurance rule (U4), adding that a single factor may pass when the rule requires no multi-factor or user-verification method* | Configure phishing-resistant `acr_values` (`phr`/`phrh`) and RFC 8176 `uv_amr` (or `mfa` with `phr`/`phrh`), or use a preset (`better-auth` fills exactly that) |
| `auth.person_listener` | `[http.person]` applies **only** in `auth.mode = "gateway"` (config parsing refuses it in `oauth` and `none` modes). In `gateway` mode, omitting `[http.person]` is allowed when no verified commands are served, and warns while disabling configured person logins/verified commands; setting it checks its own host, bind and TLS | In `oauth` mode, leave `[http.person]` unset (the person page is served beside `/mcp` at `http.public_url`). In `gateway` mode serving verified commands, configure `[http.person]` on its own HTTPS host with its own TLS certificate and key |
| `auth.secrets` | A `*_env` environment variable (`client_secret_env`) is unset in the host process environment | Export the named secret variable in the service unit/environment; never put secrets in `umbel.toml` |
| `auth.shared` | `state/shared/` is not writable or sits on a remote/FUSE filesystem | Move the workspace onto a local disk writable by the Umbel user |
| `auth.confirmations` | `mcp.confirmations = "enforce"` in a hosted mode | Set `mcp.confirmations = "require-human"` (or `"off"`, though `"require-human"` is recommended for teams) |

*(Auth profiles step U4 added `auth.provider` and `auth.person`'s declared-rule warnings; step G2 records a live run of both.)*

---

## 6. Backups (embedded store, before phase 6 archives)

On one machine with the embedded store, take state and store snapshots with `workspace backup` (selected workspace `state/` files plus every declared space's stores) or `store backup` (one space's stores). Both copy SQLite stores consistently with `VACUUM INTO`, write SHA-256 digests into `manifest.json`, and **exclude every key file by design** (D82, D214). Note that `workspace backup` records only the SHA-256 of `umbel.toml` in `manifest.json` — it does **not** copy `umbel.toml` itself or external source-collection files, which you must back up separately for full-host recovery.

### 6.1 Backup procedure

1. **Stop all writers first.** Stop every `umbel-first-party serve` process (and any scheduled CLI job) writing to the workspace so no in-flight capture or review races the snapshot.
2. **Choose a destination inside the workspace and outside `state/`** (for example `backups/2026-12-01`). `workspace backup` refuses destinations inside `state/` or escaping the workspace root.
3. **Run `workspace backup`:**

```sh
umbel-first-party --workspace /srv/umbel workspace backup path=backups/pre-move
```

Observed output (`2026-12-01`):

```json
{
  "data": {
    "bytes": 186792,
    "files": 5,
    "keysExcluded": 2,
    "manifest": "manifest.json",
    "memory": [],
    "path": "backups/pre-move",
    "spaces": [
      "ada"
    ],
    "undeclared": []
  },
  "metadata": {
    "actorKind": "human"
  },
  "success": true,
  "warnings": [
    {
      "code": "MEMORY_KEYS_NOT_BACKED_UP",
      "message": "The backup holds no key file (2 excluded, each named in its manifest): copy state/keys/ and each space's memory.keys yourself and keep them apart from it; without memory.keys a space's memory cannot be read."
    }
  ]
}
```

4. **Copy the backup directory, `umbel.toml`, and any configured source directories off the host.**
5. **Separately copy every excluded key file after the backup completes** (keep key backups apart from data backups). Read the exact paths from `backups/pre-move/manifest.json`'s `keys` array:
   - `state/keys/*` (`approval.key`, `confirmation.key`, `cursor.key`, `limits.key`, `person.key`, `relay.key` as present). Losing these invalidates in-flight approvals, confirmations or cursors, which can be retried.
   - `state/spaces/<space>/store/memory.keys` for every space that uses the `memory` plugin. **Losing `memory.keys` makes that space's sealed memory unreadable permanently** (D82). Always copy each `memory.keys` *after* `workspace backup` / `store backup` completes, and restore it to the exact path listed in `manifest.json`.
6. **Restart `umbel-first-party serve --http`.**

For a single space only, `store backup` and `store restore` work the same way (copy the backup directory into the empty target workspace before restoring):

```sh
umbel-first-party --workspace /srv/umbel store backup space=ada path=backups/ada-space
mkdir -p /srv/umbel-space-restored/backups && chmod 700 /srv/umbel-space-restored
cp /srv/umbel/umbel.toml /srv/umbel-space-restored/umbel.toml
cp -R /srv/umbel/backups/ada-space /srv/umbel-space-restored/backups/ada-space
umbel-first-party --workspace /srv/umbel-space-restored store restore space=ada path=backups/ada-space
```

Observed `store backup` and `store restore` outputs (`2026-12-01`):

```json
{
  "data": {
    "bytes": 185191,
    "files": 2,
    "manifest": "manifest.json",
    "memory": false,
    "path": "backups/ada-space",
    "space": "ada"
  },
  "metadata": {
    "actorKind": "human",
    "dev.umbel/space": "ada"
  },
  "success": true
}
```

```json
{
  "data": {
    "bytes": 185191,
    "files": 2,
    "healthy": true,
    "indexRetired": 0,
    "memory": false,
    "memoryKeys": "none",
    "path": "backups/ada-space",
    "space": "ada"
  },
  "success": true,
  "warnings": [
    {
      "code": "STORE_RESTORE_CHECK",
      "message": "store.revisions: the index (0) or the graph (0) is behind the head (2)"
    }
  ]
}
```

*(The `checks` array in `store restore` passed `store.sqlite`, `store.index`, `store.access`, `store.journal` and `store.memory`, with `store.revisions` warning only because no `knowledge-index` run had been performed on the ideas-only space.)*

### 6.2 Verifying a workspace restore

Restores run with all servers stopped, into an empty target workspace directory that already holds `umbel.toml` (declaring every space present in the backup) and a copy of the backup directory inside the target workspace (outside `state/`):

```sh
mkdir -p /srv/umbel-restored/backups && chmod 700 /srv/umbel-restored
cp /srv/umbel/umbel.toml /srv/umbel-restored/umbel.toml
cp -R /srv/umbel/backups/pre-move /srv/umbel-restored/backups/pre-move
umbel-first-party --workspace /srv/umbel-restored workspace restore path=backups/pre-move
```

`workspace restore` verifies every file's SHA-256 against `manifest.json`, links files atomically, merges the journal under the workspace lock, and runs `store-check` on every restored space. If you have spaces with `memory`, restore each `state/spaces/<space>/store/memory.keys` (at the exact path listed in `manifest.json`) before reading memory.

---

## 7. Updating to a later release *(not yet run — left to step G2)*

This section will walk updating from the first preview release (`R3`) to a later build candidate (`R2`), verifying pre-upgrade `workspace backup path=backups/pre-upgrade-<version>`, D214's automatic `<file>.v<old>.pre-migration` (and numbered `<file>.v<old>.<n>.pre-migration`) SQLite copies, `config_version` and store schema checks, and post-upgrade `workspace doctor`. See the [release specification, section 4](first-hosted-release.spec.md#4-what-every-release-note-must-state) for the rules every release note will carry.

---

## 8. Moving a local instance's records to the hosted instance

To move an existing single-person local workspace (`auth.mode = "none"`, unnamespaced principal such as `human:ada`) onto a hosted workspace (`auth.mode = "oauth"`, namespaced principal such as `human:team/ada`):

1. **Stop the local server and local person page**, then back up the local workspace:

```sh
umbel-first-party --workspace ~/ideas workspace backup path=backups/pre-move
```

2. **Prepare the hosted workspace directory** on a local disk (`chmod 700`), copy `backups/pre-move` into `/srv/umbel/backups/pre-move` (plus each `state/spaces/<space>/store/memory.keys` listed in `manifest.json` if you use memory), and write its hosted `umbel.toml` (`config_version = 9`).
3. **Map each legacy principal in `[principal.equivalents]`** and choose `spaces.ada.person` carefully:

```toml
[principal]
local_id = "team/ada"

[principal.equivalents]
"human:ada" = "human:team/ada"

[spaces.ada]
# Keep the legacy principal here so BOTH historical human:ada affirmations
# and new human:team/ada affirmations count toward standing (person_identities
# resolves forward only: legacy -> target).
person = "human:ada"
readers = ["human:team/ada"]
```

Rules enforced by configuration validation (`src/workspace/hosted.rs`) and `person_identities` (`src/plugins/record_services.rs:178-190`):
- The left-hand side (`"human:ada"`) must be a legacy principal whose namespace is **not** a declared `[auth.namespaces.*]` namespace.
- The right-hand side (`"human:team/ada"`) must be a principal that a declared namespace can produce (`human`, `agent` or `service:<namespace>/<subject>`).
- Chains (`a -> b -> c`) are refused.
- **Preserving historical affirmations:** `access::identities` lets `human:team/ada` read private records written by `human:ada` either way, **but `person_identities` resolves `[principal.equivalents]` forward only (`equivalents.get(person)`)**. Keeping `spaces.ada.person = "human:ada"` resolves to `["human:ada", "human:team/ada"]`, so `human:team/ada` can decide standing on the hosted page **and** historical affirmations recorded under `human:ada` still count. Setting `spaces.ada.person = "human:team/ada"` resolves to `["human:team/ada"]` only, so old `human:ada` affirmations would no longer count unless re-affirmed (verified by `src/plugins/record_services.rs:959-970`; end-to-end affirmed-wording check in hosted mode is left to G2).

4. **Restore into the hosted workspace:**

```sh
umbel-first-party --workspace /srv/umbel workspace restore path=backups/pre-move
```

Observed output (`2026-12-01`) restoring a local workspace with one private idea captured as `human:ada` into a hosted workspace with `[principal.equivalents]` mapping `"human:ada" = "human:team/ada"`:

```json
{
  "data": {
    "bytes": 186792,
    "files": 5,
    "keysMissing": [],
    "path": "backups/pre-move",
    "spaces": [
      {
        "healthy": true,
        "indexRetired": 0,
        "memoryKeys": "none",
        "space": "ada"
      }
    ]
  },
  "success": true,
  "warnings": [
    {
      "code": "STORE_RESTORE_CHECK",
      "message": "store.revisions: the index (0) or the graph (0) is behind the head (2)"
    },
    {
      "code": "WORKSPACE_RESTORE_CONFIG_CHANGED",
      "message": "umbel.toml is not the configuration the backup was taken under: check its spaces, access and plugins against the one that was"
    }
  ]
}
```

5. **Verify the restored records and hosted status:**

```sh
umbel-first-party --workspace /srv/umbel workspace show
umbel-first-party --workspace /srv/umbel call ideas-find '{}'
umbel-first-party --workspace /srv/umbel workspace doctor
```

Observed `workspace show` excerpt (`2026-12-01`):

```json
{
  "data": {
    "access": {
      "exact": ["library", "http"],
      "principals": "verified",
      "statistics": "per-filter"
    },
    "defaultSpace": "ada",
    "deployment": {
      "instances": "single",
      "state": null
    },
    "host": {
      "afdContract": "1.0",
      "name": "umbel",
      "version": "0.1.0"
    }
  },
  "success": true
}
```

Observed `call ideas-find '{}'` running as `human:team/ada` reading the `default_access = "private"` idea written locally by `human:ada` (`2026-12-01`):

```json
{
  "data": {
    "admitted": ["unverified", "attested", "affirmed"],
    "cut": false,
    "ideas": [
      {
        "flags": [],
        "id": "idea-24505a03e6c3305581ebd941",
        "label": {
          "affirmed": null,
          "source": null,
          "standing": "unverified"
        },
        "said": "person",
        "standing": "seed",
        "statement": "Keep backups outside state/ and copy keys separately.",
        "tags": [],
        "type": "principle",
        "version": 1
      }
    ],
    "next": null,
    "pending": {
      "staged": 0,
      "unreviewed": 1
    },
    "total": 1
  },
  "success": true
}
```

Observed `auth.principals` check with `spaces.ada.person = "human:ada"` and `[principal.equivalents] "human:ada" = "human:team/ada"` (`2026-12-01`):

```text
auth.principals [pass]: principal.local_id is namespaced and each of the 1 principal entries is one a namespace or [principal.equivalents] produces
```

### Important note on pre-fix plugin events (#3415, D233)

If the local workspace wrote plugin events before event version 4 (`#3415` / `#3569`), the hosted reader applies D233's fail-closed rule at read time without rewriting `events.jsonl`:

- Any version-3 plugin event whose stored access is `["space"]` is read **only by its writer** (including through `[principal.equivalents]`). Other readers in a shared space will not see those historical plugin event lines in `event-list` or `space-list` counts, even if the records themselves have `space` access.
- **The records themselves keep their own access** (`ideas-find`, `ideas-ask`, `knowledge-search`, etc. still read every record whose stored access admits the reader).
- Every new event written by current builds is event version 4; for **records-lane writes** (`src/plugins/ledger.rs::Invocation::access`), the host sets the event's access to the intersection of the stored access sets of the declared records the call put or decided (falling back to the plugin's own event access when a call touched no declared record).

---

## 9. Connecting a harness *(not yet run — left to step G2)*

Umbel is a resource server and never an authorization server. Each MCP client / harness must be registered (or dynamically registered, where supported) at the deployer's sign-in provider and request Umbel's scopes. This section will document client registration and exact scope lists per preset (`better-auth`, `entra`) and walk one harness end to end once steps U4, I2 and R3 land and provider F5 is confirmed.
