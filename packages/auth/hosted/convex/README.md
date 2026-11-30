# Convex hosted authentication fixture

This opt-in fixture validates `useConvexAuthAdapter` against a disposable, real Convex Auth
deployment and Chromium. It is not part of the credential-free default suite, and a local bundle
or typecheck is not hosted-provider evidence.

These fixtures execute the reviewed workspace source commit. Receipt package
versions describe manifests; they do not establish installation from npm.
Published SDK delivery needs a separate packed/downloaded fresh consumer.

## Local checks

From `packages/auth`, run:

```sh
node hosted/convex/check.mjs
```

This uses the installed Convex 1.51.0 and Convex Auth 2.1.0 SDKs to typecheck the deployable
schema, components and functions, and bundles the real React fixture. It checks backend module
paths using the pinned CLI's entrypoint filters and the hosted deployment's path-name constraint.
It also checks configuration failure, receipt redaction, cleanup orchestration, deadlines, and
fresh unauthenticated browser startup with an intentionally unreachable deployment endpoint. It
prints `hosted provider NOT RUN`; the disconnected startup check is not Convex service evidence.

The hosted entrypoint is:

```sh
node hosted/convex/run.mjs --hosted
```

Without `--hosted` or `AFD_AUTH_HOSTED_ADAPTER`, a direct invocation exits successfully with
`not-run`. The package script uses `--hosted`, so missing or invalid configuration exits with code
2 and does not emit a green receipt. Setting `AFD_AUTH_HOSTED_ADAPTER=convex` is also an explicit
request, with the same fail-closed behavior.

## Convex Auth 2.x setup

The backend is built on `@convex-dev/auth` 2.x. `convex/convex.config.ts` mounts the core `auth`
component with the email (`authEmail`), password (`authPassword`) and GitHub (`authGithub`, under
`httpPrefix: "/oauth/github"`) components; the email component brings its own rate limiter and
batch worker. `convex/auth.ts` calls `setupConvexAuth`, `setupEmailPassword` and `setupGithub`,
and `convex/auth.config.ts` lists `convexAuthProvider()`. Access tokens are signed with the
deployment's own key, so there is no `JWT_PRIVATE_KEY`, `JWKS` or `SITE_URL` to set and no
`@convex-dev/auth` CLI step. The repository holds no generated `convex/_generated` code; the
backend reaches the components through `componentsGeneric()` (`convex/components.ts`).

The app owns only its `users` table. Sessions, password hashes, verified addresses and GitHub
accounts live in the components. The user callbacks in `convex/users.ts` (`createUser` and
`onSignIn` for each method) apply the fixture's identity scope on every sign-in.

Email and password sign-up in 2.x sends a link that must be opened before the first sign-in. The
fixture has no inbox, so `convex/mail.ts` stands in for the Resend component's `sendEmail`: it
keeps the message only for one of the run's Password addresses and throws for any other address,
which rolls back the sign-up. The browser harness reads the newest link for its own address
(`mail:latestLink`) and completes the sign-up with `useCompleteSignUpWithEmailPassword`.

The run ID and suffix are the boundary of this stub inbox: anyone who knows them can read the
run's links, and can start and finish a sign-up of their own for an unused run address. A link
does not finish another browser's sign-up, which also takes the secret Convex Auth stored in that
browser, and reading leaves the messages for cleanup to remove. Keep the run ID to the run, as
0.0.x's unverified password sign-up already required.

## Disposable deployment

Use a fresh Cloud development deployment in a dedicated disposable Convex project. The fixture
pins Convex CLI `1.51.0`. Do not select a production deployment.

1. In the Convex Dashboard, create a project named for this run under the intended team, then
   create a **Development** deployment in the cloud for that project. Do not reuse a project with
   a development deployment that must be preserved.
2. Open that deployment's settings and set a short expiration, recommended 24 hours. Record its
   deployment name and the dashboard-provided `.convex.cloud` and `.convex.site` URLs. The two
   URLs must have the same deployment name.
3. From this fixture directory, select that deployment, set the server variables below, then
   deploy. The backend reads `AFD_AUTH_TEST_RETURN_URL` and the GitHub client variables when it
   is deployed, so a deploy before they are set fails.

```sh
node_modules/.bin/convex deployment select <team_slug>:<project_slug>:dev
node_modules/.bin/convex env set AFD_AUTH_TEST_RUN_ID <run id>
# ...the other variables in the table below...
node_modules/.bin/convex dev --once --typecheck enable --tail-logs disable
```

Confirm the deployment name the CLI prints matches the name recorded from the Dashboard before
continuing. If it names a different deployment, stop and correct the selection before running the
browser test. The private `package.json` in this folder establishes the CLI project root. The
relative binary paths use this fixture's own `node_modules`, and the local gate checks the pinned
CLI help and SDK compatibility. Secrets go in the deployment's environment (the Dashboard or
`convex env set`), never in this repository. `convex dev` writes `convex/_generated/` and
`.env.local` here; git ignores both, and neither is committed. This folder's `.gitignore` already
lists `.env.local`, so `convex dev` does not create or edit a `.gitignore` here.

A development deploy key (`CONVEX_DEPLOY_KEY`) can replace `convex deployment select` for both
`env set` and `dev`. It lacks the `deployment:logs:view` permission, so `--tail-logs disable`
keeps `dev --once` from failing on that permission after the functions are pushed.

The deployment requires these server variables:

| Server variable | Purpose |
| --- | --- |
| `AFD_AUTH_TEST_RUN_ID` | Exact invocation accepted by protected fixture functions |
| `AFD_AUTH_TEST_EMAIL_SUFFIX` | Dedicated synthetic-account suffix |
| `AFD_AUTH_TEST_REVISION` | Revision returned by authenticated capability preflight |
| `AFD_AUTH_TEST_RETURN_URL` | Exact loopback origin allowed after OAuth, and the origin of the sign-up link |
| `AUTH_GITHUB_CLIENT_ID` | GitHub OAuth App client ID, or a placeholder when OAuth is not run |
| `AUTH_GITHUB_CLIENT_SECRET` | GitHub OAuth App client secret, or a placeholder when OAuth is not run |

The GitHub component declares its client credentials as required, so they are always set; with
placeholders, the OAuth case stays unconfigured on the runner. The runner never provisions a
project or fabricates these values.

Password authentication is always configured. The backend refuses to send a sign-up link, and so
refuses the sign-up, unless the address contains the configured run ID and ends with the
configured suffix. It refuses a session unless the user's one verified address does too.
Protected test functions additionally require a real authenticated principal and the exact
server-configured run ID. The cleanup mutation exists only in this fixture and applies only to the
current scoped principal. In one Convex mutation it removes that user's fixture records, revokes
its sessions, and deletes its verified addresses, GitHub account, stored sign-up mail and users
row. The core deletes a revoked session's refresh tokens in a scheduled job just after.
`@convex-dev/auth` 2.1.0 has no public deletion for three rows, which stay until the deployment
is deleted: the user's password hash, the core's record that it created the user, and any user an
abandoned or repeated sign-up created before its address was confirmed. None of them can sign in
once the verified address is gone. The same transaction records exact deleted-row counts and
verifies the scoped rows it deleted are absent. A one-use random proof lets the browser read and
consume that tombstone after its session is deleted; the proof is generated in the browser
fixture, is restricted to the server run ID, and is never written to the machine receipt.

### Local backend smoke

`CONVEX_AGENT_MODE=anonymous node_modules/.bin/convex dev --once` deploys this backend to a local
Convex backend without an account. Set the server variables above with `convex env set` first,
using placeholder GitHub values. It shows the components install and the functions load. The
runner requires HTTPS deployment URLs, so this is not a substitute for the hosted run, and a local
backend is not hosted-provider evidence. Remove `.convex/`, `.env.local` and `convex/_generated/`
afterwards.

## Runner configuration

Provide secrets through the executor's local secret store. The runner reads values directly; it
does not accept a shell command, evaluate environment text, or put provider administration
secrets into the browser.

| Runner variable | Required | Meaning |
| --- | --- | --- |
| `AFD_AUTH_HOSTED_ADAPTER=convex` | yes | Explicit opt-in |
| `AFD_AUTH_HOSTED_CONVEX_URL` | yes | HTTPS deployment URL |
| `AFD_AUTH_HOSTED_CONVEX_SITE_URL` | yes | HTTPS site URL for the same canonical Convex deployment |
| `AFD_AUTH_HOSTED_REVISION` | yes | Must equal authenticated backend preflight revision |
| `AFD_AUTH_HOSTED_RUN_ID` | yes | 8-64 character alphanumeric/hyphen invocation ID |
| `AFD_AUTH_HOSTED_EMAIL_SUFFIX` | yes | Synthetic account suffix configured on the backend |
| `AFD_AUTH_HOSTED_PRIMARY_EMAIL` | yes | First identity; must contain the run ID |
| `AFD_AUTH_HOSTED_PRIMARY_PASSWORD` | yes | First identity secret |
| `AFD_AUTH_HOSTED_SECONDARY_EMAIL` | yes | Distinct second identity; must contain the run ID |
| `AFD_AUTH_HOSTED_SECONDARY_PASSWORD` | yes | Second identity secret |
| `AFD_AUTH_HOSTED_DEADLINE_MS` | no | Per-operation bound, default 60 seconds |
| `AFD_AUTH_HOSTED_RUN_DEADLINE_MS` | no | Whole-run bound, default 3 or 6 minutes |
| `AFD_AUTH_HOSTED_RECEIPT_FILE` | no | Redacted receipt path; defaults under `/private/tmp` |

TLS verification remains enabled. The browser app is served only on loopback and connects to the
configured HTTPS Convex deployment. Its authenticated preflight must return the exact revision
and the `afd-adapter`, `cleanup-v1`, `cleanup-readback-v1`, `principal-isolation`, and
`protected-read` capabilities.
This prevents a deployment URL alone from being treated as the intended fixture.

## Optional GitHub OAuth callback

The GitHub component serves its callback under the `httpPrefix` it is mounted at. Register this
exact provider callback:

```text
https://<deployment>.convex.site/oauth/github/callback
```

The callback URL is distinct from the final application return URL. The provider requests only
`read:user user:email`. Convex Auth reads GitHub's authenticated-user and email-list endpoints and
reports `emailVerified: true` only for an address from a verified email-list entry, the primary
one when it is verified, and otherwise another verified entry. The fixture refuses a profile
without a verified address and never uses the public profile email, but 2.x does not say whether
the address is the primary one. The 0.0.x fixture accepted only a verified primary address; this
one accepts any verified address the profile reports. Choose one of two identity modes:

- `run-scoped` (the default): the verified email contains the invocation run ID and ends with the
  configured suffix.
- `verified-github-account` allows an explicitly configured reusable account only when both the
  stable numeric GitHub account ID and the normalized verified email match exactly.
  Password identities still require the invocation run ID and suffix, and the three addresses must
  remain distinct.

For reusable mode, set these server variables on the disposable Convex deployment in the Dashboard.
The existing Password scope variables must also be set there:

| Server variable | Required in reusable mode | Meaning |
| --- | --- | --- |
| `AFD_AUTH_TEST_OAUTH_IDENTITY_MODE=verified-github-account` | yes | Explicitly opts into exact stable GitHub identity matching |
| `AFD_AUTH_TEST_OAUTH_GITHUB_ACCOUNT_ID` | yes | Positive numeric GitHub account ID, stored as a string |
| `AFD_AUTH_TEST_OAUTH_EMAIL` | yes | Exact verified primary email, normalized by the fixture |
| `AFD_AUTH_TEST_PRIMARY_EMAIL` | yes | First Password identity; still run-ID/suffix scoped |
| `AFD_AUTH_TEST_SECONDARY_EMAIL` | yes | Second Password identity; still run-ID/suffix scoped and distinct |

Do not put identity values in source, receipts, or issue comments. The backend identifies a
successful exact match as `github-verified-primary` in authenticated preflight; this reports the
allowlist class without returning the configured ID or email. The account ID and verified email are
both checked when the user is created, on every sign-in before the session is minted, and in the
AFD current-user query and protected fixture calls, which also require the GitHub component to map
the account back to the same user. A stale session
whose account no longer matches deployment configuration returns no user profile. Password
and GitHub users cannot share an address, so neither can link to the other by email. The exact
allowlist is a narrow fixture setting; it does not permit production deployments, broader OAuth
scopes, or other GitHub identities.

Add these runner values:

| Runner variable | Meaning |
| --- | --- |
| `AFD_AUTH_HOSTED_PROVIDER_ID=github` | Enables the OAuth case |
| `AFD_AUTH_HOSTED_PROVIDER_CALLBACK_URL` | Exact registered Convex site callback |
| `AFD_AUTH_HOSTED_RETURN_URL` | Fixed HTTP loopback origin with an explicit nonzero port, such as `http://127.0.0.1:4173` |
| `AFD_AUTH_HOSTED_OAUTH_EMAIL` | Exact GitHub verified primary email |
| `AFD_AUTH_HOSTED_OAUTH_IDENTITY_MODE` | Optional; `run-scoped` by default, or `verified-github-account` |
| `AFD_AUTH_HOSTED_OAUTH_GITHUB_ACCOUNT_ID` | Required only for reusable mode; exact positive numeric GitHub account ID |
| `AFD_AUTH_HOSTED_OAUTH_HEADFUL=true` | Opens Chromium for test-identity login |
| `AFD_AUTH_HOSTED_OAUTH_STORAGE_STATE` | Protected Playwright state for that identity |
| `AFD_AUTH_HOSTED_OAUTH_DEADLINE_MS` | Callback bound, default 180 seconds |

The headful flow supports provider login, consent, MFA, or denial UI. The runner does not
automate unknown provider forms. A storage-state file is a secret because it contains the test
identity's provider session; keep it outside the repository and delete it after the run. Neither
path exposes provider client secrets or administrative credentials to the app.

In default `run-scoped` mode, the runner requires the verified primary email to contain the exact
`AFD_AUTH_HOSTED_RUN_ID`, end with `AFD_AUTH_HOSTED_EMAIL_SUFFIX`, and differ from both Password
emails. In reusable mode, it requires the explicit numeric account ID and normalized email and
still rejects either Password email. Use reusable mode only for the exact human-approved GitHub
identity configured on both runner and deployment; do not substitute an arbitrary email, a
production deployment, or broader OAuth scopes. The runner checks these values before starting the
fixture server, and the backend independently enforces the same identity policy after OAuth.

For the supervised run, create a dedicated OAuth App in GitHub Developer Settings and register
only the callback URL above. Set its client ID and secret as `AUTH_GITHUB_CLIENT_ID` and
`AUTH_GITHUB_CLIENT_SECRET` on the disposable Convex deployment; do not put them in the runner or repository. Start the runner headfully and
complete GitHub sign-in, consent, and any MFA in Chromium. Confirm the browser returns to the fixed
loopback origin, the email shown in the app is the configured primary email, and authenticated
preflight reports `principalKind: github-verified-primary` and
`identityMode: verified-github-account`. The runner does not automate provider forms or retain the
provider response in its receipt.

The runner binds the configured loopback port and holds it before Chromium starts, so the browser
cannot contact Convex until the port preflight succeeds. If another process wins the bind race, the
run fails with `loopback-port-in-use` before any browser or provider request. Port `0`, an omitted
port, and a path/query/fragment on the return URL are rejected because the OAuth callback must
return to the exact origin the server binds.

## Assertions and receipt limits

The runner checks fresh loading to unauthenticated state, credential registration and sign-in,
actual AFD/provider identity agreement, stable snapshots, profile notifications, absence of an
invented `expiresAt`, reload and disconnect/reconnect continuity, protected read denial after
sign-out, and separation between two real principals. It accepts either `INVALID_CREDENTIALS` or
the production-safe `PROVIDER_ERROR` for a bad password because Convex may hide server text.

When configured, OAuth also checks unsupported per-sign-in scopes, real redirect initiation,
callback completion, the expected synthetic identity, and the same backend preflight. Without
OAuth, that assertion is `not-run` and the receipt is partial.

The receipt includes assertion statuses, package versions (`provider.convex` and `provider.convexAuth`, read from `hosted/convex/package.json` manifest pins), revision, deployment origin, cleanup
statuses, runtime, and limits. `runtime` is read once Chromium has launched: the executor's Node
(`process.versions.node`), the Playwright version this process loaded, and the launched browser's
name and `browser.version()`. A run that never launched the browser records each as
`not-observed`; nothing is supplied from the pinned versions. The local check launches Chromium
and confirms these values survive receipt serialization. It excludes emails, GitHub account IDs, raw provider profiles, passwords,
cookies, JWTs, refresh tokens, OAuth codes, raw error bodies, console errors, and network dumps.
Provider token rotation is not observable through `AuthAdapter` and is not claimed. The
`convex-<user id>` session ID is an identity mapping, not a revocable bearer token.

The runner verifies scoped account deletion, but it cannot delete the deployment or revoke the
upstream OAuth grant while it is still executing. Those cleanup items remain `not-run`, so its
machine receipt remains partial even when every H2 browser assertion passes. After reviewing the
receipt, saving its `runtime` block with it (the browser and executor are gone after teardown), and
recording the in-run cleanup readbacks:

1. In GitHub Developer Settings, delete the dedicated OAuth App used for this run (or revoke that
   app's grant and verify the grant is absent). This cleanup must never delete or change the GitHub
   account, its repositories, or its organizations.
2. In the Convex Dashboard, open the recorded development deployment's settings, permanently
   delete that deployment, and confirm the deletion. Expiration is only a failsafe. If the project
   was created solely for this run and is empty afterward, delete that project too.
3. Refresh the Dashboard and confirm the deployment is absent. Record the deployment name, the
   deletion time, and the absence readback separately from the runner receipt.
4. Remove any local `.env.local`, generated Convex files, provider storage state, and disposable
   execution worktree after preserving the redacted receipt. Confirm the worktree has no tracked
   changes before removing it.
