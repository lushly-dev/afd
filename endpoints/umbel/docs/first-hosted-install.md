# Guide: first hosted Umbel install on one machine

| Field | Value |
| --- | --- |
| Serves | A deployer taking one Linux machine from nothing to a small team signed in to one hosted Umbel instance on the embedded store |
| Issue | [#3626](https://github.com/lushly-dev/afd/issues/3626) (Track G of the [first hosted install plan](first-hosted-install-plan.md#track-g-the-guide), epic [#3622](https://github.com/lushly-dev/afd/issues/3622)) |
| Stage | **Step G2 (against the release and a preset):** items 3, 4, 7 and 9 written and run on `2026-12-05` against the released `umbel-first-party` `0.1.0-preview.0` and a throwaway Better Auth 1.8.0-beta.12, and items 1, 2 (option A, in-process TLS) and 5 run again on the release, with item 6's backup (not its restore) inside item 7. **Step G1** ran items 1, 2, 5, 6 and 8 against a build from source on `2026-12-01`; item 6's restore and item 8 were not run again on the release. **Step X**, a reader's walk on clean containers on `2026-12-05` by an agent with no checkout and no prior context, reached all five points of the [outcome](first-hosted-install-plan.md#the-outcome-and-when-it-is-met); its findings are fixed in this guide |
| Read first | [Phase 5 specification](phases/5-auth-hosted/spec.md) (sections 5, 6.1, 6.2), [First hosted install plan](first-hosted-install-plan.md), [First hosted release specification](first-hosted-release.spec.md) (R1), [Ideas plugin specification](plugins/ideas/spec.md) (sections 9 and 11.4, I1) |

## Verification status (2026-12-05, step X)

A reader with no checkout of this repository and no context from earlier steps followed this guide from GitHub, on
fresh containers on one private Docker network (Umbel in `debian:trixie-slim`, the provider and the agents in
`node:24-slim`), with the same throwaway Better Auth 1.8.0-beta.12 provider and made-up people as G2, and their own
agent written from section 9. All five points of the [outcome](first-hosted-install-plan.md#the-outcome-and-when-it-is-met)
were reached: the release installed, checksum-verified and served over in-process TLS; the `better-auth` preset with
the doctor healthy; two spaces each readable by the other; each person's agent signed in (`at+jwt`, EdDSA, all three
scopes), captured, staged and applied a review at level `verified` after approving on the person page, asked in
both spaces with and without `verifiedOnly`, and was refused `FORBIDDEN` writing in the other's space; a backup, and
the update to the build route's candidate from run 47457449203 with the doctor healthy and each affirmed idea still
returned. Where the guide was wrong or short, it is fixed: the person-gated call needs an MCP `2026-07-28` client,
which the SDK is not (section 9); the SDK's scope (section 9); the order of the review calls (section 4); `init`'s
output, `curl` and `sudo` (section 1); the `records.standing` warning (section 5); how to read store versions and
tell two builds apart (sections 1 and 7); the provider's `secret`, `database` and signed query (section 3.1). A backup
does not refuse a running writer ([#4251](https://github.com/lushly-dev/afd/issues/4251)). Not run in X either: an
off-the-shelf harness, a real provider deployment, a public address, a store migration during an update, item 6's
restore, and item 8 (moving a local instance's records).

## Verification status (2026-12-05, step G2)

Run on one Linux `x86_64` host (Docker 29.10.1), each part in its own container on one private Docker network, with a
throwaway CA and certificates for `idp.g2.test` and `umbel.g2.test`:

- **Umbel:** the released tarball, checksum-verified, in `debian:trixie-slim` with `ca-certificates` added, run as the
  workspace's owner. The pulled image was checked separately (section 1).
- **The provider:** Better Auth 1.8.0-beta.12 (`better-auth`, `@better-auth/oauth-provider`, `@better-auth/passkey`) on
  Node 24 with a local SQLite file, configured as section 3 shows. Two made-up people, `ada@g2.test` and `bo@g2.test`.
  **A beta, not a released 1.8** (the owner's choice, F5 in the [plan](first-hosted-install-plan.md#decisions-for-the-owner)):
  the released 1.7.29 has no `authenticationContext`, so no 1.7 login can prove a person. The preset stays provisional.
- **The people's browsers and agents:** Playwright 1.65.2's Chromium with a CDP virtual authenticator (user verification
  on) as each person's passkey, and the MCP TypeScript SDK 1.32.2's OAuth client as each person's agent (section 9).

What ran, all passing: each person enrolled a passkey; each agent discovered the provider from Umbel's metadata, signed
in with the passkey and received an `at+jwt` EdDSA token for the resource; each person captured two ideas in their own
space, staged a review affirming one and approved it on the person page with the passkey, recorded at level
`verified`; each person's `ideas-ask` in the other's space returned both ideas, and with `verifiedOnly: true` only the
affirmed one; a capture into the other's space was refused `FORBIDDEN`; the update to a later candidate (section 7);
and the same walk again after the update. `workspace doctor` was healthy before and after, with the warnings section 5
quotes. The provider, its users and the certificates were thrown away afterwards.

Not run in G2: a real provider deployment, a public address or DNS name, an off-the-shelf harness such as Claude Code
(section 9), a store migration during an update (none falls between these two builds), and the `entra` preset (the
team does not use Entra).

## Verification status (2026-12-01, step G1)

All non-provider commands in sections 1, 2, 5, 6 and 8 were executed on `2026-12-01` against a debug build of `umbel-first-party` compiled from `main` (`2213fc75d`, `cargo build --locked -p umbel-first-party --bin umbel-first-party`, Rust `1.100.0`, Linux `x86_64`), with `umask 077` and mode-`0700` workspace directories. Deployers building from source for production use `--release` (or `cargo install --locked --path endpoints/umbel/first-party`). Temporary directory paths in quoted output are shortened to `<workspace>` and `<tls>` only where the path was an ephemeral `mktemp` directory; compact doctor excerpts in sections 2 and 5 are formatted directly from the `error.details.checks` JSON emitted by `workspace doctor` with verbatim `id`, `status`, `message` and `suggestion` fields.

**Not yet run in G1 (left to step G2):**

- Downloading and verifying a released binary or container image (section 1 / section 7, waits for R3).
- Starting `umbel-first-party serve --http` against live HTTPS traffic (checked via `serve --help` in G1; live run waits for G2 and provider F5).
- Configuring a live sign-in provider preset (`better-auth` or `entra`) and passing `auth.issuers`, `auth.subjects`, `auth.person` and U4's `auth.provider` checks (section 3 and section 5, waits for provider F5).
- End-to-end two-person team login and review on a hosted Ideas configuration (section 4, waits for I2 and R3).
- Upgrading an existing hosted workspace to a later release candidate (section 7, waits for R2 and R3).
- Verifying a previously affirmed local wording under `verifiedOnly` after moving to hosted mode (unit-tested in `src/plugins/record_services.rs:959-970`; live hosted check not run in G1, G2 or X).
- Registering and connecting an MCP harness end to end (section 9, waits for R3 and provider F5).

Step G2 ran each of these on `2026-12-05` (its verification status above) except the move of an affirmed local wording into a hosted instance, which it did not walk.

---

## 1. What the machine needs

A single-machine hosted deployment runs one or more `umbel-first-party serve --http` processes on one Linux host over the embedded SQLite + Tantivy store ([phase 5 specification, 6.2](phases/5-auth-hosted/spec.md#62-topology)).

- **Local filesystem for `state/`.** Place the workspace on a local disk (`ext4`, `xfs`, `btrfs`, `apfs`, etc.). Umbel's shared state stores (`state/shared/*.sqlite3`) run SQLite in WAL mode shared through memory across processes on one machine (D29). `workspace doctor`'s `auth.shared` check inspects the filesystem with `statfs` and **fails** on network or FUSE filesystems (NFS, SMB/CIFS/SMB2, 9P, Ceph, Lustre, GFS2, OCFS2, AFS, Coda, NCP, FUSE).
- **Private directory permissions.** Create the workspace and key directories owned by the service user with mode `0700` (`chmod 700`). Keys (`state/keys/*`, TLS private keys, `state/spaces/<space>/store/memory.keys`) must be mode `0600`.
- **An HTTPS address.** Hosted mode (`auth.mode = "oauth"` or `"gateway"`) requires an absolute `https://` `http.public_url` whose host is listed in `http.allowed_hosts` and whose path matches `http.path` (default `/mcp`).
- **`sqlite3`, optional,** to read each store's schema version around an update (section 7).
- **The machine's CA bundle.** Install `ca-certificates` (Debian and Ubuntu: `apt-get install ca-certificates curl`; `curl` downloads the release below) before running the binary, even when every issuer names its own `ca_file`. Without it, the doctor fails `auth.issuers`, `auth.subjects` and `auth.person` with "the platform's certificate verifier cannot be built" (seen in G2 on a bare `debian:trixie-slim`). The image already has it.
- **The binary or the image, from the release.** Each release is a GitHub Release of this repository, tagged `umbel-v<version>`, and an image in GitHub's container registry. The first is `0.1.0-preview.0`, a preview: read its release note's update block before any update (section 7). Linux `x86_64` only, glibc 2.39 or later.

```sh
V=0.1.0-preview.0
T=umbel-first-party-$V-x86_64-unknown-linux-gnu
curl -fsSLO https://github.com/lushly-dev/afd/releases/download/umbel-v$V/$T.tar.gz
curl -fsSLO https://github.com/lushly-dev/afd/releases/download/umbel-v$V/$T.tar.gz.sha256
sha256sum -c $T.tar.gz.sha256
gh attestation verify $T.tar.gz --repo lushly-dev/afd   # optional: provenance, needs the GitHub CLI
tar xzf $T.tar.gz
sudo install -m 0755 $T/umbel-first-party /usr/local/bin/umbel-first-party   # drop sudo when already root
sha256sum /usr/local/bin/umbel-first-party   # note it: a later candidate can print the same --version
umbel-first-party --version
```

Observed (`2026-12-05`): `sha256sum` printed `OK`, the attestation's signer was `publish-umbel.yml` at `refs/tags/umbel-v0.1.0-preview.0`, and `--version` printed:

```text
umbel-first-party 0.1.0-preview.0
```

Or the image, which runs as user `10001` with its workspace at `/data` (`UMBEL_WORKSPACE=/data`):

```sh
docker pull ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.0
docker volume create umbel-data
docker run --rm -v umbel-data:/data ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.0 init /data
docker run --rm -v umbel-data:/data ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.0 workspace doctor
```

Observed (`2026-12-05`, with no registry credentials): the pull resolved to `sha256:1ec0b541fa97f4973b139965093a025661103402c7c707382924c5b035bf02e7`, `gh attestation verify oci://ghcr.io/lushly-dev/umbel-first-party:0.1.0-preview.0 --repo lushly-dev/afd` passed, and the doctor reported `"healthy": true`. The rest of this guide runs the binary; with the image, put the same files in the volume and add `-p 8443:8443` to `serve --http`.

- **Or build from source (step G1).** Build and install `umbel-first-party` from a checkout of this repository with the pinned Rust toolchain (`endpoints/umbel/rust-toolchain.toml`):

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

Observed `init` output (`2026-12-05`, the release, step X):

```json
{
  "data": {
    "config": "/srv/umbel/umbel.toml",
    "name": "umbel",
    "plugins": [],
    "spaces": [
      "main"
    ],
    "workspace": "/srv/umbel"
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

Observed `umbel-first-party serve --help` (`2026-12-01`; live HTTPS serving ran in step G2, section 3):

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

## 3. Sign-in provider and `[auth]`

Umbel is never an authorization server: people sign in at a provider you run or rent, which issues each agent's access
token and proves a person on Umbel's person page. Name the provider with a preset (the
[auth profiles specification](phases/5-auth-hosted/auth-profiles.spec.md), section 7): `better-auth`, run here, or
`entra`. Both are **provisional** until confirmed against a released deployment, and the doctor says so.

### 3.1 Better Auth

Better Auth 1.8 or later, since a login proves a person only through `authenticationContext`, which 1.7 lacks. G2 ran
**1.8.0-beta.12**; a released 1.8 had not shipped on `2026-12-05`. The parts of its configuration Umbel depends on, as
run (the issuer is the base URL with Better Auth's default `/api/auth` path):

```js
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";

const UMBEL = "https://umbel.example.com/mcp"; // http.public_url
const UMBEL_SCOPES = ["umbel:read", "umbel:write", "umbel:approve"];
// Sessions a passkey sign-in created. In memory, as G2 ran it: one process, emptied by a restart (which fails
// closed, to acr "0") and never pruned. A real deployment records the sign-in method on the session row instead.
const passkeySessions = new Set();

export const auth = betterAuth({
  baseURL: "https://idp.example.com",
  secret: process.env.BETTER_AUTH_SECRET,
  database: yourDatabase, // G2 and X: a local SQLite file
  databaseHooks: {
    session: {
      create: {
        after: async (session, ctx) => {
          if (ctx?.path === "/passkey/verify-authentication") passkeySessions.add(session.id);
        },
      },
    },
  },
  plugins: [
    jwt(), // access tokens are EdDSA JWTs, typed at+jwt
    passkey({
      rpID: "idp.example.com",
      origin: "https://idp.example.com",
      authenticatorSelection: { userVerification: "required", residentKey: "required" },
    }),
    oauthProvider({
      loginPage: "/login", // your page that signs in with a passkey and continues the request
      consentPage: "/consent",
      scopes: ["openid", ...UMBEL_SCOPES],
      resources: [{ identifier: UMBEL, name: "Umbel", allowedScopes: UMBEL_SCOPES }],
      authenticationContext: {
        acrValuesSupported: ["0", "phr"],
        // phr and mfa only for a passkey sign-in; the plugin required user verification
        resolve: ({ session }) =>
          passkeySessions.has(session.id) ? { acr: "phr", amr: ["mfa"] } : { acr: "0", amr: ["pwd"] },
      },
      advertisedMetadata: { claims_supported: ["sub", "acr", "amr", "auth_time", "iss", "aud", "exp", "iat"] },
    }),
  ],
});
```

How a session was created is yours to track: Better Auth reports no `amr` for its own sign-in pages, so `resolve`
must not return `phr` for a password or a social login. The login page posts the passkey assertion to
`/api/auth/passkey/verify-authentication` with the signed `oauth_query` of the authorize request, and Better Auth
continues to the client's redirect. A page built on Better Auth's browser client with `oauthProviderClient()` is meant
to add it; G2 and X used a plain page that built it with beta.12's internal helper, which is not a public export
(only a hashed chunk under `@better-auth/oauth-provider/dist/` holds it), so check how your version exposes it.

Register two kinds of client (G2 used the server-only `auth.api.adminCreateOAuthClient`, which needs a signed-in
session):

- **Umbel's person page:** confidential (`token_endpoint_auth_method = "client_secret_basic"`), scope `openid`,
  redirect URI `http.public_url` followed by `/d/return` (here `https://umbel.example.com/mcp/d/return`). Its id goes in
  `umbel.toml`, its secret in the environment variable `umbel.toml` names.
- **Each harness's agent:** section 9.

The doctor's `auth.provider` check prints this checklist; work through it at the provider.

### 3.2 `[auth]`

`umbel-first-party init` writes `[principal] on_behalf_of = "local"`, which a hosted mode refuses: replace it with a
namespaced `local_id`. One issuer can both issue agents' tokens and prove people; say so with `access_tokens = true`,
since a person login's issuer refuses to accept tokens by omission (`WORKSPACE_CONFIG_INVALID` naming
`auth.issuers.<alias>.access_tokens`):

```toml
config_version = 10

[principal]
local_id = "ba/operator"

[http]
bind = "0.0.0.0:8443"
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"

[auth]
mode = "oauth"

[auth.namespaces.ba]
person = { issuer = "ba", client_id = "<the person page's client id>", client_secret_env = "UMBEL_PERSON_CLIENT_SECRET" }

[auth.issuers.ba]
issuer = "https://idp.example.com/api/auth"
namespace = "ba"
preset = "better-auth"
access_tokens = true
# ca_file = "tls/provider-ca.pem"  # only for a provider whose certificate is not from a public CA

[mcp]
confirmations = "require-human"
```

The preset fills the token and login rules; a key the file sets wins. Export `UMBEL_PERSON_CLIENT_SECRET` in the
service's environment, never in `umbel.toml`.

Observed (`2026-12-05`), the `auth.*` checks against the live provider (G2's names were `idp.g2.test` and
`umbel.g2.test`, with a throwaway CA in `ca_file`):

```text
auth.mode            [pass]: auth.mode is "oauth" with 1 token issuer(s) (ba)
auth.public_url      [pass]: http.public_url https://umbel.g2.test:8443/mcp is https, its host allowed, its path http.path
auth.tls             [pass]: [http.tls] on 0.0.0.0:8443: every certificate is valid for more than 14 days, and the files are this user's, the key readable by its owner only (client_auth = "none")
auth.trusted_proxies [pass]: http.trusted_proxies is not set: ...
auth.ca_files        [pass]: ba trusts only the 1 root(s) of tls/ca.pem; every other issuer is reached through the platform's roots
auth.issuers         [pass]: Each issuer's metadata names it and its keys or introspection answer as the verifier needs (ba)
auth.provider        [warn]: preset better-auth is provisional: passkey acr and amr claims are not yet confirmed against a released Better Auth 1.8+ deployment; issuer `ba`: the better-auth preset filled auth.issuers.ba.subject_claim = "sub", auth.issuers.ba.algorithms = ["EdDSA"], auth.issuers.ba.token_types = ["at+jwt"], auth.issuers.ba.token_id_claim = "jti", auth.issuers.ba.client_id_claim = "client_id", auth.issuers.ba.scope_claims = ["scope"], auth.namespaces.ba.person.subject_claim = "sub", auth.namespaces.ba.person.scopes = ["openid"], auth.namespaces.ba.person.claims_supported_check = "fail", auth.namespaces.ba.person.acr_values = ["phr"], auth.namespaces.ba.person.uv_amr = ["mfa"]; issuer `ba`: confirm at Better Auth what Umbel cannot see: (1) ... (8)
auth.subjects        [pass]: Every issuer whose subject claim is sub publishes public subjects
auth.services        [warn]: ba set(s) neither services.clients nor services.claim, so only sub == client_id marks a service token there, and an app-only token marked only by a claim maps to a person
auth.principals      [pass]: principal.local_id is namespaced and each of the 4 principal entries is one a namespace or [principal.equivalents] produces
auth.person          [pass]: Each person login asks for a user-verified class its provider supports, and the provider's ID tokens carry acr and amr (ba)
auth.person_listener [pass]: [http.person] is not set: mode oauth serves the person page beside the MCP path, at http.public_url
auth.secrets         [pass]: Each secret variable is set: UMBEL_PERSON_CLIENT_SECRET
auth.shared          [pass]: state/shared/ is writable and on a local file system
auth.confirmations   [pass]: mcp.confirmations is "require-human": it governs only ordinary confirm_prompt commands, never a person-gated one
```

`auth.services` warns because no client is a service; a team whose agents all act for a person can leave it.

---

## 4. Spaces, people, readers and scopes for a team

Use the [Ideas README's hosted instance for several people](../plugins/ideas/README.md#a-hosted-instance-for-several-people),
which step I2's test runs: one space per person with `person` set to them, colleagues as `readers`, and
`writers = "person"` so only a space's person writes there, whatever scopes the provider grants. Add it to section 3's
file, with two changes for a single Better Auth issuer: section 3's one `ba` namespace and issuer serve both tokens and
the person login, where the README has separate `idp` and `as` issuers; and in each `human:ba/<sub>`, Better Auth's
`sub` is the user's id (the `id` column of its `user` table), not a name or an email. Put `default_space = "team"` at the
top of the file with `config_version`, add `first_class_tools` to section 3's `[mcp]` table, and append the rest:

```toml
# At the top, beside config_version = 10:
default_space = "team"

# In section 3's [mcp] table, beside confirmations = "require-human":
first_class_tools = ["ideas-capture", "ideas-ask", "ideas-guide"]

# Appended:
[access.groups.team]
members = ["human:ba/<ada's user id>", "human:ba/<bo's user id>"]

[spaces.team]
readers = ["group:team"]

[spaces.ada]
person = "human:ba/<ada's user id>"
readers = ["human:ba/<ada's user id>", "group:team"]

[spaces.bo]
person = "human:ba/<bo's user id>"
readers = ["human:ba/<bo's user id>", "group:team"]

[plugins]
enabled = ["ideas"]

[plugins.ideas]
source = "compiled:ideas"

[plugins.ideas.grants.records_write]
allow = ["ada", "bo"]
default_access = "space"
writers = "person"

[person]
decision_ttl_s = 3600
```

With `better-auth`, a passkey login is `verified`, so leave `verified_levels` at its default. The provider's
`allowedScopes` for the resource are `umbel:read`, `umbel:write` and `umbel:approve`, unqualified; the host's
`writers = "person"` keeps each person to their own space.

The calls an agent makes, in order. Stage and apply are not first-class tools, so they go through `afd-call`:

1. `ideas-capture` with `space`, an `idempotencyKey` and `ideas` (each with `statement`, `type` and `said`). The answer
   lists each idea's `id`.
2. `afd-call` with `command: "ideas-review-stage"` and `input: { space, review: "new", proposals: [{ decide: "affirm",
   idea: "<id>", version: 1, reason }] }`. `version` names the wording being decided; without it the call fails
   `VALIDATION_ERROR` ("proposals[0].version is required: name the wording"). The answer gives `review` and `digest`.
3. `afd-call` with `command: "ideas-review-apply"`, `input: { space, review, part: "*", digest }` and `confirm: true`.
   It needs the person, so it answers `input_required` with the person page's URL (section 9 has the exact shape); the
   agent retries the same call after the person approves.
4. `ideas-ask` with `space` and `question`, and `verifiedOnly: true` for only what the space's person affirmed.

Observed (`2026-12-05`, two made-up people, each with their own passkey and agent):

```text
PASS ada captures 2 ideas in their space
PASS ada stages a review affirming one
PASS ada's apply asks for the person page: https://umbel.g2.test:8443/mcp/d/g2xjjrtnitxb3u2cgv3zirl32q
  person page after approve: Approved You approved this request. You can close this page; the agent's next try runs it.
PASS ada's affirmation applies at level verified: level=verified
PASS bo captures 2 ideas in their space
PASS bo stages a review affirming one
PASS bo's apply asks for the person page: https://umbel.g2.test:8443/mcp/d/5arseqeu4atwhnkmvlgoyks6la
PASS bo's affirmation applies at level verified: level=verified
PASS bo asks in ada's space: 2 ideas
PASS bo's verifiedOnly ask in ada's space returns only what ada affirmed: ["idea-bee42aaee52bc3b90dc0aea8"]
PASS ada's verifiedOnly ask in bo's space returns only what bo affirmed: ["idea-f13f46f888389e4cf4dc2293"]
PASS bo cannot capture in ada's space: FORBIDDEN
```

The person page's login at the provider rested on each person's passkey sign-in (the provider above resolves `phr`
for no other session), and Umbel recorded each decision at `verified`.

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
| `auth.issuers` | Provider OIDC/OAuth discovery metadata or JWKS cannot be reached over HTTPS without redirects, returned `issuer` mismatches config, JWKS lacks usable signing keys (`kid`) or matching `algorithms`, or introspection endpoint/credentials fail *(passed in G2, section 3.2)* | Verify exact `issuer` URL, outbound HTTPS connectivity, `ca_file`, provider signing `algorithms` / JWKS `kid`s, and introspection client credentials |
| `auth.provider` | An issuer names a provisional preset (both `better-auth` and `entra` are, until confirmed against a real deployment), reads `scope` while `auth.scope_qualifier` is set, or has an `audience` other than `http.public_url` (each a warning; it never fails). It also notes each value a preset filled and the provider-side settings Umbel cannot see *(warned as expected in G2, section 3.2)* | Work through the checklist it prints at the provider; see the [auth profiles specification](phases/5-auth-hosted/auth-profiles.spec.md), section 7 |
| `auth.subjects` | Issuer uses `sub` while provider's `subject_types_supported` omits `public` (or metadata unreachable) *(passed in G2, section 3.2)* | Configure provider for public subjects or set `subject_claim` to a stable public claim (such as `oid`) |
| `auth.services` | Token issuer declares neither `services.clients` nor `services.claim` (warn) | Set `services = { clients = [...] }` or `services.claim = { name = "...", value = "..." }` so app-only tokens do not map to humans |
| `auth.principals` | `principal.local_id` is not namespaced (`<ns>/<id>`), or a `readers`/approver/group member entry cannot be produced by any namespace or `[principal.equivalents]` | Namespace `principal.local_id` (`team/operator`) and map legacy local principals via `[principal.equivalents]` |
| `auth.person` | A namespace's person login without a declared assurance rule lacks valid `acr_values`/`uv_amr`, pairs `mfa` with a non-phishing-resistant `acr`, or provider `claims_supported` omits `acr`/`amr` (a warning where the login sets `claims_supported_check = "warn"`, as `entra` does) *(passed in G2, section 3.2); warns once per declared assurance rule (U4), adding that a single factor may pass when the rule requires no multi-factor or user-verification method* | Configure phishing-resistant `acr_values` (`phr`/`phrh`) and RFC 8176 `uv_amr` (or `mfa` with `phr`/`phrh`), or use a preset (`better-auth` fills exactly that) |
| `auth.person_listener` | `[http.person]` applies **only** in `auth.mode = "gateway"` (config parsing refuses it in `oauth` and `none` modes). In `gateway` mode, omitting `[http.person]` is allowed when no verified commands are served, and warns while disabling configured person logins/verified commands; setting it checks its own host, bind and TLS | In `oauth` mode, leave `[http.person]` unset (the person page is served beside `/mcp` at `http.public_url`). In `gateway` mode serving verified commands, configure `[http.person]` on its own HTTPS host with its own TLS certificate and key |
| `auth.secrets` | A `*_env` environment variable (`client_secret_env`) is unset in the host process environment | Export the named secret variable in the service unit/environment; never put secrets in `umbel.toml` |
| `auth.shared` | `state/shared/` is not writable or sits on a remote/FUSE filesystem | Move the workspace onto a local disk writable by the Umbel user |
| `auth.confirmations` | `mcp.confirmations = "enforce"` in a hosted mode | Set `mcp.confirmations = "require-human"` (or `"off"`, though `"require-human"` is recommended for teams) |

*(Auth profiles step U4 added `auth.provider` and `auth.person`'s declared-rule warnings. Step G2's live run is in section 3.2; `auth.person`'s declared-rule warning needs a declared rule, such as `entra`'s, which G2 did not run.)*

**`records.standing` on section 4's configuration.** The doctor warns that a space with a standing record kind has no
person ("... no record there can be affirmed or attested: team"), for the shared `team` space, which has no single
person by design. It does not make the workspace unhealthy. Its suggestion still cites `config_version = 6`; the key
it names, `person` under `[spaces.<id>]`, is current.

**`stores.lag` on a team's Ideas-only workspace.** On `umbel-v0.1.0-preview.0`, after the first capture the doctor warns `stores.lag` ("behind the head: ada: index 0, graph 0, head 9; ...") and suggests `knowledge-index`, which a workspace without the Knowledge plugin does not have. It does not make the workspace unhealthy. Builds after [#4217](https://github.com/lushly-dev/afd/issues/4217)'s fix compare a space's index and graph only where a loaded plugin builds them, so the check passes and says which spaces it did not compare. `store-check`, `store-restore` and `workspace-restore` warned `store.revisions` the same way; builds after [#4319](https://github.com/lushly-dev/afd/issues/4319)'s fix judge it as the doctor does, so a space nothing indexes passes there too.

---

## 6. Backups (embedded store, before phase 6 archives)

On one machine with the embedded store, take state and store snapshots with `workspace backup` (physical copy of selected workspace `state/` files plus every declared space's SQLite/Tantivy stores) or `store backup` (portable `space-archive.v1` archive of one space's stores, exported from one read transaction per store — documents and memory are separate transactions and independent stores, with no write freeze). Both write SHA-256 digests into `manifest.json`, and **exclude every key file by design** (D82, D214). Note that `workspace backup` records only the SHA-256 of `umbel.toml` in `manifest.json` — it does **not** copy `umbel.toml` itself or external source-collection files, which you must back up separately for full-host recovery.

### 6.1 Backup procedure

1. **Decide whether to back up live or quiet.** A backup may be taken while servers run. Read `live` in the result. An `unjournaled` count above zero means the copy holds changes whose journal entries and events it lacks; after a restore, `store-check` reports the document ones that carry a trace id, fall within journal retention, and are over a minute old. Not counted: a write whose append was already waiting when the backup began, holds and history erasures, and the state stores (a task may restore completed without its effect, and limits and usage may undercount). For a copy with nothing counted, stop every `serve` and scheduled job, or pass `requireQuiet=true` so the backup refuses instead (D270, [#4251](https://github.com/lushly-dev/afd/issues/4251)).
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

## 7. Updating to a later release

Read the new release's update block first ([release specification, section 4](first-hosted-release.spec.md#4-what-every-release-note-must-state)):
it names the configuration version, each store's schema version and whether a migration runs at open. A preview
moves forward only; going back across a migration means restoring the backup below.

1. **Stop every writer:** each `umbel-first-party serve` process and any scheduled CLI job.
2. **Back up**, and copy what the backup leaves out (`umbel.toml`, `state/keys/`, and each space's
   `state/spaces/<space>/store/memory.keys`, at the paths `manifest.json`'s `keys` lists):

   ```sh
   umbel-first-party --workspace /srv/umbel workspace backup path=backups/pre-upgrade-<new version>
   mkdir -m 700 /srv/umbel-keys-pre-upgrade
   cp -a /srv/umbel/umbel.toml /srv/umbel/state/keys /srv/umbel-keys-pre-upgrade/
   # and each space's memory keys, at the paths manifest.json's "keys" lists, for example:
   # cp -a --parents state/spaces/<space>/store/memory.keys /srv/umbel-keys-pre-upgrade/   (run in /srv/umbel)
   ```

3. **Install the new binary** (section 1) or pull the new image tag.
   Note each store's schema version, to compare after the update (needs `sqlite3`; run in `/srv/umbel` with the
   server stopped):

   ```sh
   find state -name '*.sqlite3' | sort | while read -r f; do echo "$f $(sqlite3 "$f" 'PRAGMA user_version')"; done
   ```

   Run it again after step 4 and compare: a raised version means that store was migrated and its
   `.pre-migration` copy is beside it.

4. **Run the doctor with the new binary** before serving: a store it migrates at open is first copied to
   `<file>.v<old>.pre-migration` (D214), and the host refuses to open if the copy fails.
5. **Serve again**, and check one person's agent can still read what was affirmed before.

Observed (`2026-12-05`): from the release to a later candidate the build route made from `main` at `eca3314dd` (run
[47457449203](https://github.com/lushly-dev/afd/actions/runs/47457449203); not published, and still versioned
`0.1.0-preview.0`), on the team workspace after section 4's walk. The backup's answer, summarized from its JSON
(counts in place of lists; an Ideas-only workspace has no `memory.keys`, so only `umbel.toml` and `state/keys/` were
copied beside it):

```text
backup success: True {'bytes': 534909, 'files': 12, 'keysExcluded': 5, 'manifest': 'manifest.json', 'memory': 0, 'path': 'backups/pre-upgrade-candidate', 'spaces': 2, 'undeclared': 0}
```

Each store's `PRAGMA user_version` was the same before and after (`store.sqlite3` 6, `events.vis.sqlite3` 2,
`person.sqlite3` 4, `limits.sqlite3` 2, `nonces.sqlite3` 1, `usage.sqlite3` 1), so no migration ran and no
`.pre-migration` copy was made: **this update did not exercise a migration**, which the first release that changes a
store's version will. The candidate's doctor was healthy, with section 5's warnings. After serving it, both people's
agents signed in again and section 4's walk passed a second time, and each `verifiedOnly` ask still returned the
idea affirmed before the update.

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
- **Preserving historical affirmations:** `access::identities` lets `human:team/ada` read private records written by `human:ada` either way, **but `person_identities` resolves `[principal.equivalents]` forward only (`equivalents.get(person)`)**. Keeping `spaces.ada.person = "human:ada"` resolves to `["human:ada", "human:team/ada"]`, so `human:team/ada` can decide standing on the hosted page **and** historical affirmations recorded under `human:ada` still count. Setting `spaces.ada.person = "human:team/ada"` resolves to `["human:team/ada"]` only, so old `human:ada` affirmations would no longer count unless re-affirmed (verified by `src/plugins/record_services.rs:959-970`; end-to-end affirmed-wording check in hosted mode was not run in G1, G2 or X).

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

## 9. Connecting a harness

Umbel is a resource server and never an authorization server, so each person's harness signs in at your provider as
an OAuth client the provider knows. A harness finds the provider itself: Umbel answers an unauthenticated request
`401` with `WWW-Authenticate: Bearer resource_metadata="https://umbel.example.com/.well-known/oauth-protected-resource/mcp", scope="umbel:read"`,
and that document names the provider.

**What the harness asks for.** Both the challenge and the protected-resource metadata advertise only `umbel:read`
(`scopes_supported: ["umbel:read"]`, observed `2026-12-05`), so a harness that takes its scope from there gets a read-only token and must sign in again
when a write is refused for scope. The MCP TypeScript SDK's `auth()` does exactly that unless it is passed the scope:
call it with `scope: "umbel:read umbel:write umbel:approve"`, as setting the scope in the client's metadata alone is
not enough. Configure any harness to ask for those three scopes where it lets you, and send the `resource` parameter (`http.public_url`), which Better Auth needs to issue a JWT for Umbel.

**Registering it at Better Auth.** Register one client per harness: public (`token_endpoint_auth_method = "none"`,
PKCE), `application_type = "native"` for a desktop harness's loopback redirect (Better Auth refuses an `http`
loopback redirect on a web client), the harness's redirect URI, scope `umbel:read umbel:write umbel:approve`, and
**linked to the resource** (`resources: ["https://umbel.example.com/mcp"]`); without the link the authorize request
fails `invalid_target` ("client ... is not linked to resource(s)"). Dynamic registration stays off. Tell each person
the client id to put in their harness's server entry.

**Observed end to end (`2026-12-05`).** Each person's agent was a script built on the MCP TypeScript SDK's OAuth
client (`@modelcontextprotocol/sdk` 1.32.2, `auth()`), the code an SDK-based harness runs: given only the server URL
`https://umbel.g2.test:8443/mcp` and the client id, it read the metadata, opened the provider's authorize page in the
person's browser, received the code on its loopback listener (`http://127.0.0.1:33418/callback`) and exchanged it:

```text
PASS ada's agent is sent to sign in
PASS ada's agent gets a token
  token: typ=at+jwt alg=EdDSA aud="https://umbel.g2.test:8443/mcp" scope="umbel:read umbel:write umbel:approve" sub=FOnyyAKNZxpLhv25V8TCQmedrfIsaQzm
```

**The SDK signs in; it does not make the person-gated call.** SDK 1.32.2 speaks MCP up to `2025-11-25`. Through it,
capture, stage and ask work, but `ideas-review-apply` fails:

```text
CONFIRMATION_REQUIRED: 'ideas-review-apply' needs a person's confirmation through the host
suggestion: Call 'ideas-review-apply' on its own (its own tool, a grouped tool or afd-call) from an MCP 2026-07-28 client, so the host can ask the person.
```

G2's and X's agents therefore sent their calls themselves, as plain HTTP `POST`s to `http.public_url` speaking
`2026-07-28`, with the SDK's token. What a `2026-07-28` call needs:

- Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`, `Accept: application/json, text/event-stream`,
  `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: tools/call` and `Mcp-Name: <tool>`, where `<tool>` is `params.name` (`afd-call` for stage and apply);
  a missing or mismatched `Mcp-Method` or `Mcp-Name` fails `-32020`.
- In `params._meta`: `"io.modelcontextprotocol/protocolVersion": "2026-07-28"` and
  `"io.modelcontextprotocol/clientCapabilities": { "elicitation": { "url": {}, "form": {} } }`.
- The apply's first answer is `result.resultType: "input_required"`, with the person page at
  `result.inputRequests.relay.params.url` (an `elicitation/create` in `url` mode) and a `result.requestState`. Show the
  URL to the person; after they approve, send the same call again with `inputResponses: { relay: { action: "accept" } }`
  and that `requestState` beside `name` and `arguments`. The answer is the apply's result.

**Not run:** an off-the-shelf harness such as Claude Code. A harness that supports remote MCP servers with OAuth
connects the same way: add `https://umbel.example.com/mcp` as an HTTP server, give it the registered client id where
it asks for one, and sign in when it opens the provider. Only a harness that speaks `2026-07-28` and declares URL elicitation can apply a review (no such harness has been
tried); one that does not can capture, stage and ask, but cannot apply a review.
