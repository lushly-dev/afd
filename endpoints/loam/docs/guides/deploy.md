# Deploying Loam

Reader: **Deployer**. Loam ships one shell across three hosts: a static site for local browser workspaces, a hosted
server (`loam-host` and its OCI image) for teams with identity and MCP, and a desktop application
(`loam-desktop`). This page gives each host's rules in full; nothing outside these guides is
needed to follow it.

Nothing in this repository is published or hosted for you (D107, D112). Deployers build and run
their own site, container, or signed installers from the workspace.

## 1. Static site (`--host static`)

The static site serves Loam for single-person browser workspaces using `local` identity only. A
static host never serves a `provider` deployment (`DEPLOYMENT_PROVIDER_NEEDS_HOST`), has no MCP
endpoint, and cannot run `stdio` mounts (`MOUNT_TRANSPORT_UNAVAILABLE`).

Build the site with the Loam CLI (passing the web shell's built `dist/` directory):

<!-- not-run: example command assumes a pre-existing loam.deployment.toml and built web dist in the deployer's directory (the full runnable static write flow is exercised in quickstart-app.md) -->
```sh
loam deployment write \
  --config loam.deployment.toml \
  --dist endpoints/loam/packages/web/dist \
  --out dist/site \
  --host static
```

Configure your static file host with five rules:

1. **SPA fallback (D74).** Serve the requested file if it exists; otherwise, for requests whose
   `Accept` header names `text/html`, serve `index.html` with status `200` so workspace and project
   deep links load cleanly. Return `404` for missing non-HTML assets.
2. **Response headers (section 3.5).** Every response must carry:
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: no-referrer`
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Strict-Transport-Security: max-age=31536000` (on HTTPS)
   Shell HTML pages (`index.html`, `404.html`) must also send:
   - `Content-Security-Policy`: the `<meta>` policy written into `index.html`, plus
     `; frame-ancestors 'none'` (browsers ignore `frame-ancestors` in `<meta>` tags, so it must
     travel as an HTTP header).
   - `Permissions-Policy: camera=(), microphone=(), geolocation=(), local-network=(), loopback-network=()`
3. **Caching.** Serve `index.html`, `404.html`, and `deployment.json` with
   `Cache-Control: no-cache`, and hashed `assets/*` files with
   `Cache-Control: public, max-age=31536000, immutable`.
4. **Second-origin sandbox (D62, section 3.2).** If the deployment includes view apps or a copilot
   frame, serve `sandbox/` from a **different registrable site** (for example
   `https://loam-sandbox.example.net` when the shell is on `https://loam.example.com`) with
   `Content-Security-Policy: ...; frame-ancestors https://loam.example.com`.
5. **Path-scoped frame policies (sections 3.5 and 17).** `sandbox/copilot/` and `sandbox/renderer/`
   are frames with their own policies, which replace rule 4's for every file under them. With the
   sandbox on `https://loam-sandbox.example.net` and the shell on `https://loam.example.com`:
   - `sandbox/copilot/`: `default-src 'none'; script-src https://loam-sandbox.example.net/sandbox/copilot/; worker-src blob:; connect-src 'none'; frame-ancestors https://loam.example.com`
   - `sandbox/renderer/`: `default-src 'none'; script-src https://loam-sandbox.example.net/sandbox/renderer/; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors https://loam.example.com`

   `copilotFramePolicy` and `rendererFramePolicy` in `@lushly-dev/loam-cli/frame-policy` write them
   for your origins. Match each by the path the browser asked for, and do not let a link or rewrite
   move a file into or out of either directory: `loam-host` and the desktop app refuse one that does.
   Manifest version 5 **worker apps** (`[view] runtime = "worker"`, including builder-authored and
   exported apps) run exclusively inside `sandbox/renderer/` under `rendererFramePolicy`, so any
   deployment that hosts worker apps or the in-shell builder must serve `sandbox/` on its second
   origin with this path-scoped header.

### Trying the site on your own machine

To open a written `dist/site` in a browser on `127.0.0.1`, save this as `serve.mjs` and run
`node serve.mjs dist/site 8080`. It follows rules 1 to 3 (SPA fallback, the response headers
including the shell's CSP, and caching), which is enough for native apps and the Console. It
serves one origin only, so it does not meet rule 4: view apps, worker apps and the builder need
the second-origin sandbox of a real deployment.

```js
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const [dir = 'dist/site', port = '8080'] = process.argv.slice(2);
const root = resolve(dir);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const index = await readFile(join(root, 'index.html'), 'utf8');
const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(index)?.[1];

createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
  let file = normalize(join(root, pathname === '/' ? 'index.html' : pathname));
  if (file !== root && !file.startsWith(root + sep)) return res.writeHead(403).end();
  let body = await readFile(file).catch(() => null);
  if (!body && (req.headers.accept ?? '').includes('text/html')) {
    file = join(root, 'index.html'); // rule 1: SPA fallback with status 200
    body = await readFile(file);
  }
  if (!body) return res.writeHead(404).end();
  const name = file.slice(root.length + 1);
  const headers = {
    'Content-Type': types[extname(file)] ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cache-Control': name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (name === 'index.html' || name === '404.html') {
    if (csp) headers['Content-Security-Policy'] = `${csp}; frame-ancestors 'none'`;
    headers['Permissions-Policy'] =
      'camera=(), microphone=(), geolocation=(), local-network=(), loopback-network=()';
  }
  res.writeHead(200, headers).end(body);
}).listen(Number(port), '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/`));
```

## 2. Hosted server (`loam-host`)

For a team workspace (`[host] kind = "hosted"`, `[identity] mode = "provider"`), `loam-host` runs
one Node.js process that writes the site into `<data>/public/site`, serves the shell, Better Auth
provider, MCP endpoint (`<base>mcp`), trust-record transport (`<base>api/kernel/call`), and hosted
mount relay (`<base>mounts/<instance>/mcp`), and keeps secrets in memory only.

### One deployment per origin

The session cookie (`__Secure-better-auth.session_token`) is host-only with `Path=/`, and OAuth
metadata lives at the origin's root (`/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server`). Setting `base_path` to a subpath other than `/` is for
a reverse proxy that maps a path onto a dedicated origin, never for sharing an origin with another
application (`loam-host check` warns `HOST_ORIGIN_SHARED` when `base_path != "/"`).

### Development profile

For local evaluation or end-to-end testing without external TLS or SMTP:

<!-- not-run: starts a long-running local HTTPS dev server requiring a deployment config -->
```sh
loam-host dev --deployment loam.deployment.toml
```

`loam-host dev` creates `.loam-dev/` (`0700` with `.gitignore`), generates a self-signed
certificate and `0600` auth secret, binds `https://localhost:<port>` and a separate loopback
sandbox origin, and writes mail to `.loam-dev/mail.jsonl`. Use `loam-host bootstrap --dev` (while
`dev` is stopped) to create the organization and owner invitation.

### Production configuration (`loam.server.toml`)

A production server needs `loam.server.toml` beside your `loam.deployment.toml` (version 4 with
`[host] kind = "hosted"`). Choose either direct TLS termination or a TLS-terminating reverse proxy
in front of loopback HTTP.

#### Option A: Direct TLS (`[tls]`)

```toml
server_version = 1
origin = "https://loam.example.com"
listen = "0.0.0.0:8443"
data = "/data"

[tls]
cert_file = "/config/fullchain.pem"
key_file = "/run/secrets/privkey.pem"

[sandbox]
origin = "https://loam-sandbox.example.net"
listen = "0.0.0.0:8444"

[auth]
secret_file = "/run/secrets/auth-secret"

[mail]
transport = "smtp"
from = "Loam <no-reply@loam.example.com>"
smtp_url_file = "/run/secrets/smtp-url"
```

Renew certificates on disk and send `SIGHUP` to reload the TLS context without dropping the
process (`loam-host` validates the new pair atomically and keeps the previous context on failure).

`tls.key_file` can be a link. Start and reload both follow it and check the file it leads to: a regular file
(not a pipe or device) with no group or other permission bits. Keep the key, its folder and any link to it
owned by the server's user or root, and writable by no one else.

**With Certbot,** `live/<name>/fullchain.pem` and `live/<name>/privkey.pem` are links into `archive/<name>/`,
and each renewal repoints them. By default only root can read the key and enter those folders.

- **A server that can read them** names the two links, and a deploy hook sends it `SIGHUP`. In a container,
  mount both `live/<name>` and `archive/<name>` read-only, side by side as they are under `/etc/letsencrypt`,
  or the links lead nowhere.
- **A server with its own user,** as in the image, needs copies, made by a deploy hook that runs as root:
  1. Stop unless `$RENEWED_LINEAGE` is this server's `/etc/letsencrypt/live/<name>`. Certbot runs every hook in
     `renewal-hooks/deploy/` for each certificate it renews, so without this another site's certificate and
     key would replace Loam's.
  2. Copy `fullchain.pem` and `privkey.pem` from there to the files `loam.server.toml` names, the key with
     mode `0600` and owned by the server's user (`install -m 0600 -o <user>` does both; the image's user is
     `10001`). In a container, mount the folder that holds the copies, not each file, or a renewal does not
     reach the server.
  3. Send `SIGHUP` to the server's main process, only after both copies.

  Make the same copies by hand before the first start.

After a renewal, look for `tls-reloaded` in the log. `tls-reload-failed` means the old certificate is still
being served.

#### Option B: Behind a TLS-terminating reverse proxy

Terminate TLS at a proxy on the same host or pod sidecar and bind `loam-host` to loopback only:

```toml
server_version = 1
origin = "https://loam.example.com"
listen = "127.0.0.1:8080"
data = "/data"

[sandbox]
origin = "https://loam-sandbox.example.net"
listen = "127.0.0.1:8081"

[auth]
secret_file = "/run/secrets/auth-secret"

[mail]
transport = "smtp"
from = "Loam <no-reply@loam.example.com>"
smtp_url_file = "/run/secrets/smtp-url"
```

Forward the original `Host` header (`loam.example.com`) and reject untrusted `X-Forwarded-Host`
headers at the proxy; `loam-host` enforces `Host` against `origin` (`421 Misdirected Request`) and
ignores forged client IP headers for rate limiting.

### Lifecycle commands

<!-- not-run: production server lifecycle commands require /config, /run/secrets, and a long-running process -->
```sh
# 1. Validate configuration, secret permissions, and deployment compatibility
loam-host check \
  --server /config/loam.server.toml \
  --deployment /config/loam.deployment.toml \
  --dist /app/dist

# 2. Bootstrap the organization once (with the server stopped)
loam-host bootstrap \
  --server /config/loam.server.toml \
  --deployment /config/loam.deployment.toml \
  --slug acme \
  --name "Acme" \
  --owner-email owner@example.com

# 3. Start the server (stops cleanly on SIGTERM/SIGINT within 10 s)
loam-host start \
  --server /config/loam.server.toml \
  --deployment /config/loam.deployment.toml \
  --dist /app/dist

# 4. Read-only health check and diagnostics (safe while the server runs)
loam-host health --server /config/loam.server.toml
loam-host doctor --server /config/loam.server.toml --deployment /config/loam.deployment.toml
```

### Backups and restore

While `loam-host start` runs, it backs up `loam.sqlite` and `auth.sqlite` once a day and keeps the
newest seven sets in `backups/` in the data directory. Nothing needs configuring; these are the
defaults in `loam.server.toml`:

```toml
[backups]
enabled = true
interval_hours = 24   # 1 to 168
keep = 7              # 1 to 365
# directory = "/mnt/backups/loam"
```

Each set is a directory named by its time in UTC, such as `2026-12-03T04-00-00.000Z`, and holds both
databases, each checked after it was copied. A set is as private as the data directory: it holds
every account and session.

- **A lost disk takes `backups/` with it.** Set `directory` to another volume, owned by the server's
  account with mode `0700`, or copy the sets away with your own tool. Copy only the directories
  named by a time: one named `.partial-…` is still being written or being removed.
- **Give each server its own directory,** not a link to one. Two servers sharing one would remove each other's sets.
- **Allow the space:** `keep` copies of both databases, and one more while a set is made. A backup
  does not start unless the volume has free the size of both databases with their `-wal` files, a
  tenth more and 64 MiB, so it leaves room for the live databases.
- **Watch for failures:** the server keeps serving when a backup fails, writes `backup-failed` with
  the reason to its log and tries again within the hour. `loam-host doctor` warns with
  `HOST_BACKUP_STALE` when the newest set is over two intervals old.
- **Back up the rest yourself:** the configuration files, the secrets and `journal.jsonl` are not in
  a set.

To restore a set:

1. Stop the server.
2. Move `loam.sqlite`, `auth.sqlite` and any `-wal` and `-shm` files beside them out of the data
   directory. An old `-wal` file beside a restored database can damage it.
3. Copy both files of one set into the data directory, owned by the server's account with mode
   `0600`. Always restore the two together: the workspace names people by their accounts.
4. Run `loam-host doctor`, then start the server.

A restored `auth.sqlite` is as it was when the set was made, so a session, member or agent removed
since then is back: remove it again.

### OCI image and Kubernetes secret permissions

Build the two-stage OCI image from the repository root:

<!-- not-run: requires Docker daemon and builds a full container image -->
```sh
docker build \
  -f endpoints/loam/packages/host/Containerfile \
  --build-arg LOAM_REVISION="$(git rev-parse HEAD)" \
  --build-arg LOAM_VERSION="0.1.0" \
  -t loam-host:local \
  .
```

The image runs as non-root UID/GID `10001`, keeps `/data` at mode `0700`, carries no secrets,
compilers, or package managers, and uses `loam-host health` for its `HEALTHCHECK`.

Because `loam-host` checks that every secret file (and `tls.key_file`) has no group or other
permission bits (`(mode & 0o077) === 0`, refusing group-readable files with
`HOST_SECRET_PERMISSIONS`), do **not** mount a Kubernetes `Secret` volume directly with `fsGroup`
and `defaultMode: 0400`: the kubelet ORs group read (`0440`, owned by `root:10001`) onto read-only
Secret volumes under `fsGroup`, while without `fsGroup` a `0400` root-owned Secret file cannot be
read by UID `10001` (`HOST_SECRET_UNAVAILABLE`, or `HOST_CONFIG_INVALID` for `tls.key_file`).

Instead, pass secrets into the pod in one of two ways:

1. **Environment variables (`*_env`, recommended behind a TLS-terminating sidecar or ingress):**
   Configure `auth.secret_env`, `mail.smtp_url_env`, and `oidc.<id>.client_secret_env` in
   `loam.server.toml` and inject each value from a Kubernetes `Secret` via `valueFrom.secretKeyRef`:

   ```yaml
   spec:
     securityContext:
       runAsNonRoot: true
       runAsUser: 10001
       runAsGroup: 10001
       fsGroup: 10001
     containers:
       - name: loam-host
         image: loam-host:local
         env:
           - name: LOAM_AUTH_SECRET
             valueFrom:
               secretKeyRef:
                 name: loam-secrets
                 key: auth-secret
           - name: LOAM_SMTP_URL
             valueFrom:
               secretKeyRef:
                 name: loam-secrets
                 key: smtp-url
   ```

2. **File-backed secrets (required for `[tls] key_file` when terminating TLS inside `loam-host`):**
   Mount the Kubernetes `Secret` into an `initContainer` and copy each secret into a shared
   memory-backed `emptyDir` (`medium: Memory`) as a regular file owned by `10001:10001` with mode
   `0400`, then mount that `emptyDir` read-only at `/run/secrets` in the `loam-host` container:

   ```yaml
   spec:
     initContainers:
       - name: stage-secrets
         image: busybox:1.37
         command:
           - sh
           - -ec
           - |
             cp /raw-secrets/privkey.pem /run/secrets/privkey.pem
             chown 10001:10001 /run/secrets/privkey.pem
             chmod 0400 /run/secrets/privkey.pem
         volumeMounts:
           - name: raw-secrets
             mountPath: /raw-secrets
             readOnly: true
           - name: staged-secrets
             mountPath: /run/secrets
     containers:
       - name: loam-host
         image: loam-host:local
         securityContext:
           runAsNonRoot: true
           runAsUser: 10001
           runAsGroup: 10001
         volumeMounts:
           - name: config
             mountPath: /config
             readOnly: true
           - name: staged-secrets
             mountPath: /run/secrets
             readOnly: true
           - name: data
             mountPath: /data
     volumes:
       - name: config
         configMap:
           name: loam-config
       - name: raw-secrets
         secret:
           secretName: loam-secrets
       - name: staged-secrets
         emptyDir:
           medium: Memory
       - name: data
         persistentVolumeClaim:
           claimName: loam-data
   ```

### Browser MCP clients (`[mcp]`)

`<base>mcp` answers its own origin only. To let a browser MCP client on another origin call it, list the client's
origin:

```toml
[mcp]
client_origins = ["https://client.example.net", "http://localhost:6274"]
```

- **What a listed origin gets:** the CORS preflight and the CORS headers on `<base>mcp`, on
  `/.well-known/oauth-protected-resource` (both forms) and on
  `/.well-known/oauth-authorization-server<base><identity.path>`, with its origin echoed and
  `Vary: Origin`. Never `*`, and never `Access-Control-Allow-Credentials`: the client sends its
  bearer token, not the shell's cookie.
- **Its token and registration:** the token endpoint, `<base><identity.path>/oauth2/token`, and
  client registration, `<base><identity.path>/oauth2/register`, answer a listed origin's preflight
  and `POST` the same way, allowing `Content-Type` and `Authorization`. The server never shows the
  provider the browser's cookies on these calls, so a client exchanges its code or refresh token on
  the grant alone. Registration is still refused, since the provider registers no client without a
  signed-in session: a browser client is identified by its client metadata document or registered
  ahead, and CORS only lets it read the refusal. Its user signs in and
  consents by navigation to the authorization endpoint, which sends no CORS.
- **What it does not get:** `DELETE <base>mcp` and a stream's `Last-Event-ID` are not allowed, so
  the client lets its session expire. See phase 6's 3.6.
- **Rules:** each entry is an origin as a browser sends it, `https:`, or `http:` only on `localhost`,
  a `127.x.x.x` address or `[::1]`; at most 16; never the server's own host and port or the
  sandbox's, by either scheme (`HOST_CONFIG_INVALID`). An unlisted origin is refused with 403, as before.

### Networks with their own NAT64 prefix (`[avatar]`)

The server imports a person's remote picture once, and connects only to public addresses. On an IPv6
network that reaches IPv4 through NAT64 with a prefix of its own (RFC 6052), a private IPv4 address
can look public inside that prefix. Name the prefix in `loam.server.toml` so the import refuses it:

```toml
[avatar]
blocked_prefixes = ["2001:db8:64::/96"]   # your network's NAT64 prefix; default: none
```

- **You don't need this** for the well-known prefix `64:ff9b::/96`, or a prefix outside `2000::/3`:
  those are always refused. The list only adds refusals and never allows an address.
- **Pictures on IPv4-only hosts stop importing** when they resolve through the prefix. The person
  keeps the picture they had, or initials. Someone setting their own picture is told it could not be
  imported, without the prefix; a single sign-on picture is skipped with only a line in the server's log.
- **Rules:** each entry is an IPv6 CIDR prefix; at most 16, and the same text not twice
  (`HOST_CONFIG_INVALID`).

### Discovery documents (`[discovery]`)

Control public MCP discovery in `loam.server.toml`:

```toml
[discovery]
server_card = true   # default: on  — serves <base>mcp/server-card (SEP-2127)
ai_catalog = false   # default: off — serves /.well-known/ai-catalog.json
agent_guide = false  # default: off — serves <base>mcp/agents.md
```

- **Server Card (`<base>mcp/server-card`):** Public by default (`application/mcp-server-card+json`),
  served with `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=3600`, `ETag`, and
  `304`. It exposes the workspace's display name and MCP endpoint URL to anyone who can reach the
  server, and discloses no package version, tools, instances, projects, or members. Set
  `server_card = false` if the workspace name itself must remain private.
- **AI Catalog (`/.well-known/ai-catalog.json`):** Off by default (`404` without CORS). Turn on
  only when you want automated domain-level discovery to point clients to the Server Card.
- **Agent Guide (`<base>mcp/agents.md`):** Off by default (`404` without CORS). When enabled,
  generates plain Markdown documenting OAuth 2.1 connection steps, scopes, and the hosted MCP
  command list (no app commands or mounted instances).

`endpoints/loam/packages/host/server.json` describes Loam's OCI image for the MCP Registry schema
(`2025-12-11`), never a private deployment. Its namespace and image coordinates are placeholders
until publication is admitted (D112).

### Emitted MCP skills (`[skills]` and `[host] skills`)

By default, authenticated MCP endpoints (`<base>mcp` on `loam-host` and `loam-inbound` on desktop)
emit Loam's shell skill (`use-loam`) plus validated `[[skills]]` from deployer-installed apps under
`skill://<plugin.id>/<skill-name>/...` via AFD's `io.modelcontextprotocol/skills` extension
(D241). Stored artifacts (`source: 'artifact'`) and remote mounted servers' own MCP skills are
never emitted, and public discovery documents (`server-card`, `ai-catalog.json`, `agents.md`)
never list skill names or contents.

- **Hosted toggle (`loam.server.toml`):** set `[skills] emit = false` to disable skill emission on
  `<base>mcp` (or `[host] skills = false` in `loam.deployment.toml` v4/v5, which applies to both
  hosted and desktop deployments).
- **Private hosted storage (`<data>/skills/`):** for `--host hosted`, `loam deployment write`
  omits declared `[[skills]]` directories from `<data>/public/site/apps/<instance>/` and writes
  validated skill files into a private directory (`<data>/skills/<instance>/`, mode `0700`, or
  `--skills-out <dir>` when invoking the CLI directly). Anonymous HTTP requests under
  `/apps/<instance>/` never serve skill files (`404`), and `<base>mcp` enforces live agent standing
  and workspace membership on every `skills/*` and `resources/*` request.

```toml
# loam.server.toml — disable hosted MCP skill emission
[skills]
emit = false
```

```toml
# loam.deployment.toml (v4/v5) — disable MCP skill emission in the deployment projection
[host]
kind = "hosted"
skills = false
```

### People's own AI keys (`[host] keys`)

A server of your own that serves a static Loam on a person's computer can keep their keys for AI
services, and let the apps it starts use them without seeing them (D279). It needs
`createKeyHost` from `@lushly-dev/loam-deployment/keys`, which uses Node alone:

```js
const keys = await createKeyHost({
  apps, // each app with `[mount.keys]`: { instance, app, services, use, trusted, lent }
  store: systemPasswordStore(),
  name: keysName(), // `keysName(folder)` for a trial, so that it never touches the person's keys
  file: join(stateFolder, 'keys.json'), // dates and choices, never a key
});

// Before your own routes, for each request to the shell's address:
if (keys.shell(request, response, { origin: 'http://127.0.0.1:8080', base: '/' })) return;

// For each start of an app's server:
const lease = keys.lend('pictures');
const server = spawn(command, args, { env: { ...env, ...lease.env } });
server.on('exit', () => lease.end());
```

Then set `keys = true` under `[host]` in `loam.deployment.toml` (version 5), which shows Settings, then
Keys. Without a server that does this, leave it out: the section would only say that the keys could not
be read. Serve the shell on loopback alone. A hosted Loam and the desktop app refuse it
(`DEPLOYMENT_KEYS_UNAVAILABLE`).

## 3. Desktop installers (`loam-desktop`)

The `loam-desktop.yml` workflow builds unsigned installers and SHA-256 checksums for Linux (`.deb`,
`.AppImage`), Windows (`.msi`), and macOS (`.app`, `.dmg`) using
`pnpm --filter @lushly-dev/loam-desktop build:installers`. Because code signing and notarization
require platform identities only a distributor can hold, `build:installers` (`build-installers.mjs`)
is strictly for unsigned quarantine/CI builds: it strips all `APPLE_*` and `TAURI_SIGNING_*`
environment variables and passes `--no-sign` to `tauri build`.

To build signed, updatable installers for your own distribution:

1. Generate a Tauri updater keypair
   (`pnpm --filter @lushly-dev/loam-desktop exec tauri signer generate`) and export both compile-time
   environment variables read by Loam's Rust updater (`src-tauri/src/updater.rs`; the updater stays
   off unless both are set):
   - `LOAM_UPDATER_PUBKEY`: the base64-encoded minisign public key.
   - `LOAM_UPDATER_ENDPOINT`: the `https://` URL of your update feed (`latest.json`).
2. Supply platform and updater signing credentials in your build environment and a Tauri config
   override JSON file (`override.json`, placed in `endpoints/loam/packages/desktop/` or passed by
   absolute path) with `{ "bundle": { "createUpdaterArtifacts": true } }`:
   - **macOS:** `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, and
     App Store Connect notarization credentials (`APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` or
     API key).
   - **Windows (Authenticode):** add `bundle.windows.certificateThumbprint` or
     `bundle.windows.signCommand` to `override.json`.
   - **Updater bundle signing (minisign):** `TAURI_SIGNING_PRIVATE_KEY` (and
     `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if encrypted).
3. Build the workspace packages, bundled web site, third-party notices, and signed Tauri bundles on
   each target OS (always include `--config dist-notices/tauri.notices.json` so third-party notices
   are packaged beside the app):

   <!-- not-run: requires Tauri toolchain, platform signing credentials, and override.json -->
   ```sh
   pnpm -F "@lushly-dev/loam-desktop..." -F "!@lushly-dev/loam-host" build
   pnpm --filter @lushly-dev/loam-desktop build:site
   pnpm --filter @lushly-dev/loam-desktop build:notices
   pnpm --filter @lushly-dev/loam-desktop exec tauri build \
     --config dist-notices/tauri.notices.json \
     --config override.json \
     -- --locked
   ```

   Then publish the signed installers and HTTPS `latest.json` updater feed.

For local desktop data storage, backups, and restore procedures, see
[the desktop store guide](desktop-store.md).
