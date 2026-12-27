# @lushly-dev/afd-auth

Provider-agnostic authentication adapters for AFD applications. The main
entrypoint exposes the `AuthAdapter` contract, structured auth errors, the auth
middleware, multi-tab session synchronization, and the Mock and Better Auth
adapters.

Auth command definitions are available from the optional commands subpath:

```ts
import { createAuthCommands } from '@lushly-dev/afd-auth/commands';

const authCommands = createAuthCommands(adapter, { signInTimeoutMs: 10_000 });
```

They are defined on Zod Mini, with their JSON Schemas written out, so a browser host bundles neither
classic Zod nor `toJSONSchema` for them. A host that loads code in stages can take
`createAuthSessionGetCommand(adapter)` and `createAuthMutationCommands(adapter, options)`, the two
parts `createAuthCommands` returns together, from the same subpath.

The Mock's capabilities are attached from `@lushly-dev/afd-auth/mock-capabilities`
(see [Mock](#mock)).

React hooks are available from the optional `@lushly-dev/afd-auth/react`
subpath:

```ts
import { createAuthHooks, useConvexAuthAdapter } from '@lushly-dev/afd-auth/react';

const { useSession, useUser } = createAuthHooks(adapter);
```

The root import stays usable for server and non-React consumers without
installing React, `@lushly-dev/afd-server`, or `zod`. Import
`useConvexAuthAdapter` from `/react` and `createAuthCommands` from `/commands`
when those integrations are needed.

## Middleware

```ts
import { createAuthMiddleware } from '@lushly-dev/afd-auth';

const middleware = createAuthMiddleware(adapter, { exclude: ['public-cmd'] });
```

| Adapter state | Result |
| --- | --- |
| `unauthenticated` | `UNAUTHORIZED`, not retryable |
| `loading` | `UNAUTHORIZED`, retryable |
| `authenticated`, `session.expiresAt` at or before now (or not a valid date) | `TOKEN_EXPIRED`, retryable |
| `authenticated` | sets `context.auth`, fills `context.actor` from the session user and runs the command |
| any state, with `credentials` afd-server verified (below) | deletes `context.auth`, keeps `context.actor` and runs the command, without reading the session; `auth-*` commands are `UNAUTHORIZED` |
| any state, with `credentials` afd-server verified but expired | deletes `context.auth` and returns `TOKEN_EXPIRED`, retryable, without reading the session (even for `exclude`d or `auth-*` commands) |

- The built-in commands `auth-sign-in`, `auth-sign-out` and `auth-session-get`
  (`AUTH_COMMAND_NAMES`) always run, so a signed-out caller can sign in.
  `exclude` adds more commands.
- `auth-sign-in` is exposed to the palette and the CLI, not to agents or MCP:
  a person signs in, so an agent is never handed a password or a sign-in to
  drive, and asks the person instead.
- The middleware sets or deletes `context.auth` on every call, excluded
  commands included. A handler never sees a `context.auth` that the caller
  supplied.
- With a verified session, a `human` (or missing) `context.actor` becomes
  `{ kind: 'human', id: user.id, label: user.name }`. An `agent`, `service` or
  `script` actor keeps its identity and gets `onBehalfOf: user.id`, replacing any
  `onBehalfOf` the caller set.
- Importing the package types `context.auth` as
  `AuthenticatedSessionState | undefined` through a `CommandContext` module
  augmentation.
- `Session.expiresAt` is optional. A session without it (Convex) is never
  rejected as expired; the provider manages the token lifetime.
- `clock` (afd-core's `Clock`, default the system clock) is the time
  `expiresAt` is compared with. A host that gives `MockAuthAdapter` a clock of
  its own, as a kernel with a fake or replayed clock does, passes the same one
  here.

### Calls authorized by a token

On an MCP server that verifies tokens, a call's caller is the token, not the
session the adapter holds. Tell the middleware which calls those are:

```ts
import { createAuthMiddleware } from '@lushly-dev/afd-auth';
import { isVerifiedCredentials } from '@lushly-dev/afd-server/credentials';

const middleware = createAuthMiddleware(adapter, { isVerifiedCredentials });
```

- A host that serves MCP with token authorization through this middleware
  must pass it. Without it, a token's call would be gated on the adapter's
  session and its actor stamped with the session user, so afd-server's
  `createMcpServer` and `createMcpHandler` with `auth` throw when they are
  built with this middleware lacking it, in `middleware` directly or inside
  `composeMiddleware`. A server without `auth` is unaffected. A middleware
  wrapped in a function of your own is not seen, so pass the option there too,
  and take `isVerifiedCredentials` from the copy of afd-server that serves the
  request: each copy keeps its own brand.
- afd-server marks the `credentials` object it sets after verifying a token
  with a private brand, and freezes it; `isVerifiedCredentials` recognises only
  that object, and only until its `expiresAt` (or the end of its request).
- A nested call keeps the brand only if it is given the same `credentials`
  object; a copy is an ordinary caller's.
- The built-in auth commands are refused for such a call with `UNAUTHORIZED`:
  a token has no session to read, sign in to or sign out of.
  `credentials` a caller puts on the context itself (on a direct registry, say),
  a copy of branded ones, and those a host's `createContext` sets are not
  recognised and get the session treatment above.
- `@lushly-dev/afd-server/credentials` loads nothing else of the server, so
  the import costs a browser bundle a few hundred bytes. The root import of
  this package still needs no `@lushly-dev/afd-server`.

## Sign-in results

`SignInOptions` is `{ method: 'credentials', email, password? }`,
`{ method: 'oauth', provider, scopes?, redirectTo? }` or
`{ method: 'passkey', autoFill? }` (`autoFill` offers passkeys in the browser's
autofill). An adapter without passkeys throws `PASSKEY_UNSUPPORTED`; a dismissed
or timed-out ceremony is `PASSKEY_CANCELLED`. Neither is retryable: only the
person can try again.

`AuthAdapter.signIn()` may resolve with a `SignInOutcome`:
`{ kind: 'signed-in' }`, `{ kind: 'redirect', url? }` (OAuth continues at the
provider) or `{ kind: 'pending' }` (another step, such as email verification).
Resolving with nothing is still allowed and counts as `signed-in`.

`auth-sign-in` uses it to report what happened:

- `redirect` / `pending`: returns the current (not yet signed-in) state with
  "Not signed in yet" reasoning and a `SIGN_IN_REDIRECT` or `SIGN_IN_PENDING`
  warning. The redirect URL is in the warning's `details.url`.
- otherwise: waits for the next non-loading `onAuthStateChange`, up to
  `signInTimeoutMs` (default 10 s), and returns the new session. If the wait
  runs out it returns the current state with a `SIGN_IN_PENDING` warning; if
  the adapter settles on no session it fails with `PROVIDER_ERROR`.

## Capabilities

An adapter may also offer these, each optional on `AuthAdapter`:

| Member | What it does |
| --- | --- |
| `refresh()` | Reads the session from the provider now; resolves once `getSession()` holds the answer |
| `sessions` | `listSessions()` and `revokeSession(handle \| 'others' \| 'all')` for the signed-in person |
| `passkeys` | `listPasskeys()`, `addPasskey({ name? })`, `renamePasskey(id, name)`, `removePasskey(id)` |
| `organization` | `membership(orgId)` (the role, or `null`), `listMembers`, `invite`, `listInvitations`, `cancelInvitation`, `removeMember`, `setRole`, `leave`, and for the invitee `listOwnInvitations`, `acceptInvitation`, `rejectInvitation` |

- A `SessionRow` is `{ handle, current, createdAt, updatedAt, expiresAt?, device? }`.
  The handle is the first 16 hex characters of SHA-256 over the session's
  token; the token stays in the adapter's memory. `device` is a label read from
  the user agent, such as `Chrome on macOS`. No IP address leaves the adapter.
- A `PasskeyRow` is `{ id, name?, createdAt, deviceType?, backedUp? }`, with no
  key material.
- Every `organization` call names the organization by id. An empty id is a
  `TypeError`, so no call can fall back to the provider's active organization.

## Adapters

All adapters accept `onListenerError`. Each `onAuthStateChange` subscriber
runs in its own `try/catch`: one that throws does not stop the others from
seeing the change, and does not make `signIn()`/`signOut()` reject. The error
goes to `onListenerError`, or is rethrown in a microtask when none is set.

### Convex

The adapter supports `@convex-dev/auth` 2.x and 0.0.x starting at **0.0.100**.
If you use an older 0.0.x release, **upgrade Convex Auth and redeploy your
Convex backend** to pick up the
[authentication fixes](https://github.com/convex/convex-auth/security/advisories).
Your app supplies Convex Auth. For compatibility, AFD 3.x still accepts
0.0.95–0.0.99 as optional peers, so upgrading AFD alone won't update them.

Each line takes a different options shape. Keep to one shape for a component's
life because the 0.0.x shape calls `useAuthActions` as a hook.

**2.x**, where each sign-in method has its own hook. Call the hooks for the
methods the app offers and pass the functions they return:

```ts
import { useAuthActions } from '@convex-dev/auth/react';
import { useSignInWithEmailPassword } from '@convex-dev/auth/methods/email-password/react';
import { useSignInWithGithub } from '@convex-dev/auth/methods/github/react';

const adapter = useConvexAuthAdapter({
  signOut: useAuthActions().signOut,
  signInWithPassword: useSignInWithEmailPassword(api.auth).signIn,
  oauth: { github: useSignInWithGithub(api.auth).signIn },
  useConvexAuth,
  meQuery: () => useQuery(api.users.me),
});
```

- Credentials sign-in calls `signInWithPassword({ email, password })`. A
  missing password is `INVALID_CREDENTIALS`, and a missing
  `signInWithPassword` is `PROVIDER_ERROR`.
- An OAuth sign-in calls `oauth[provider]`, forwarding `redirectTo`, and resolves
  with a `redirect` outcome. A provider missing from `oauth` is rejected with
  `PROVIDER_ERROR`, and so are `scopes`.
- In 2.x, `redirectTo` must be an absolute `http` or `https` URL that the
  deployment allows as a redirect origin; 0.0.x accepted a relative path.
- The 2.x methods return errors as values. `INVALID_CREDENTIALS`,
  `USER_NOT_FOUND` and the password rules become `INVALID_CREDENTIALS`, so a
  form does not reveal which accounts exist. `RATE_LIMITED` becomes
  `PROVIDER_ERROR`, with the wait in its suggestion. An `OTHER_ERROR` is mapped
  from its `cause`, so a failed fetch is `NETWORK_ERROR`.

The 2.x support is checked against the types of `@convex-dev/auth` 2.1.0, by
unit tests, and by the hosted Convex fixture, which runs on 2.x. A credentialed
hosted run is tracked in #3006.

2.x email and password sign-up sends a link that must be opened before the first
sign-in, so a test without an inbox needs a stand-in for the Resend component's
`sendEmail`; the hosted fixture's `convex/mail.ts` is one.

**0.0.x**, through `useAuthActions().signIn`:

```ts
const adapter = useConvexAuthAdapter({
  useAuthActions,
  useConvexAuth,
  meQuery: () => useQuery(api.users.me),
  passwordProviderId: 'password', // default: the stock Password() provider
});
```

- Credentials sign-in calls `signIn(passwordProviderId, { email, password, flow: 'signIn' })`.
  A missing password is rejected with `INVALID_CREDENTIALS`.
- OAuth sign-in forwards `redirectTo`. `scopes` are rejected with
  `PROVIDER_ERROR`: Convex configures scopes on the provider in
  `convex/auth.ts`.
- Errors use the same codes as Better Auth: `InvalidAccountId`,
  `InvalidSecret` and `Invalid credentials` become `INVALID_CREDENTIALS`, fetch
  failures `NETWORK_ERROR`, everything else `PROVIDER_ERROR`. Production
  Convex deployments hide server error text unless it is thrown as a
  `ConvexError`, so there bad credentials surface as `PROVIDER_ERROR`.

For both lines:

- The state is `loading` while `meQuery` returns `undefined`, and
  `unauthenticated` when it returns `null`.
- The session has no `expiresAt`, because Convex refreshes its token
  internally.
- The hook returns the same adapter object on every render.

### Better Auth

```ts
import { passkeyClient } from '@better-auth/passkey/client';
import { createAuthClient } from 'better-auth/client';
import { organizationClient } from 'better-auth/client/plugins';

const client = createAuthClient({ plugins: [organizationClient(), passkeyClient()] });
const adapter = new BetterAuthAdapter({ client, initial }); // initial: optional
```

- Tested on Better Auth 1.7.31 with `@better-auth/passkey` 1.7.31, both pinned
  exactly in this package's development dependencies.
- `BetterAuthAdapter` forwards OAuth `scopes` and `redirectTo` (as
  `callbackURL`) to `signIn.social`, and reports its redirect URL as a
  `redirect` outcome.
- `initial` is the state to report until the client's session store first
  answers, such as a session the page read from its server. `refresh()` calls
  the store's `refetch`. Better Auth's `refetch` resolves even when the
  provider did not answer, keeping the stale session, so `refresh()` rejects
  then: `NETWORK_ERROR` for a transport failure, `REFRESH_FAILED` otherwise. A
  401 is an answer: the session is gone. `dispose()` unsubscribes from the
  store and settles any in-flight `refresh()` without updating state.
- It has all three capabilities. `passkeys` and passkey sign-in need
  `passkeyClient()` and the server's `passkey()` plugin, `organization` needs
  `organizationClient()` and `organization()`; without them the provider
  answers `PROVIDER_ERROR`. `sessions` uses Better Auth's own routes, and
  `/list-sessions` needs a fresh session.
- Passkey calls check for WebAuthn first (`PASSKEY_UNSUPPORTED`), and
  `autoFill: true` checks `PublicKeyCredential.isConditionalMediationAvailable()`
  too. Better Auth's client reports a network failure while verifying an
  assertion as a cancelled ceremony, so `PASSKEY_CANCELLED` can also mean that.
- Session handles are forgotten on sign-out, on bulk revocation (`others` or `all`), and whenever the user changes.
- `removeMember` takes a membership id; one containing `@` is a `TypeError`.
- Better Auth lists and accepts invitations only for a verified email.

### Mock

`MockAuthAdapter` is for tests. It takes `{ delay?, clock? }`. `clock` (afd-core's
`Clock`) times its sessions: one expires an hour after sign-in on it, and
`refresh()` signs out a session past its `expiresAt`.

Its capabilities live in their own subpath, so a host that only signs in with
the Mock (a first paint) never bundles them. Until they are attached,
`sessions`, `passkeys` and `organization` are `undefined` and a passkey sign-in
is `PASSKEY_UNSUPPORTED`:

```ts
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { withMockCapabilities } from '@lushly-dev/afd-auth/mock-capabilities';

const adapter = withMockCapabilities(new MockAuthAdapter({ clock }), {
  roles: { acme: { 'mock-user-ada@example.com': 'owner' } },
});
```

- It attaches all three, in memory and on the Mock's clock, to the same
  adapter. Call it once per Mock: a second call throws a `TypeError`.
- `roles` is `{ [organizationId]: { [userId]: role } }`. Owners and admins
  manage members and invitations; only an owner makes or changes an owner, and
  the last owner can neither leave nor be demoted.
- A passkey sign-in signs in the holder of the passkey added last, and with
  none is `PASSKEY_CANCELLED`. `_setPasskeyCeremony('cancel' | 'unsupported' | 'complete')`
  sets how later ceremonies end.

## Session sync

`SessionSync` exchanges typed `SessionSyncMessage` values: `signed-in`,
`signed-out`, `session-refreshed`, `profile-updated` (both with an optional
`userId`) and `visibility-refresh`. Received payloads are validated and reduced
to those fields; `notifySessionChanged()` throws a `TypeError` for an invalid
message.

Received messages are debounced per type by `debounceMs`. `signed-out` is
delivered at once and cancels older messages still waiting, so it is never
coalesced away.

`SessionSync.acquireRefreshLockAsync()` uses the Web Locks API
(`navigator.locks.request` with `ifAvailable: true`) where available for atomic
cross-tab mutual exclusion, releasing automatically on `releaseRefreshLock()`,
`dispose()`, `lockTimeoutMs`, or tab close. When Web Locks is unavailable or
denied (for example in an opaque origin or older runtime without Web Locks;
Node 24+ exposes `navigator.locks`), it falls back to `localStorage`, waiting
`lockCheckDelayMs` after writing the lock and reading it back before claiming
it. `SessionSync.acquireRefreshLock()` always uses `localStorage` as a
synchronous best-effort fallback, recording an instance owner so only that
owner can release its current lock; a lock timestamp more than one second in
the future counts as stale. Because `acquireRefreshLock()` uses `localStorage`
only, it does not mutually exclude a Web Locks holder — do not mix sync and
async lock calls for the same `lockKey`. Because `localStorage` has no
compare-and-swap, the fallback remains non-atomic under a simultaneous
cross-tab race.

## Integration evidence

`pnpm -F @lushly-dev/afd-auth exec vitest run src/adapters/better-auth.integration.test.ts`
starts the installed Better Auth provider on an ephemeral loopback port with its memory
adapter. The actual vanilla client and `BetterAuthAdapter` exercise registration,
cookie issuance, credential rejection, sign-in, session expiry mapping, independent
session read-back, sign-out and revocation of the old cookie. A small Node cookie jar
forwards real `Set-Cookie` values; it does not implement browser cookie policy.
The test disposes subscriptions, closes sockets and discards all synthetic data.
Both the real vanilla store and the legacy function accessor are supported.

The separate browser suite installs only development tooling and runs without
provider credentials:

```sh
pnpm -F @lushly-dev/afd-auth exec playwright install chromium
pnpm -F @lushly-dev/afd-auth test:browser
```

`browser/lifecycle.test.ts` starts the actual Better Auth memory provider and
bundles a small application using `BetterAuthAdapter`, `createAuthHooks` and
`SessionSync`. Chromium uses its own cookie jar and two real tabs in one fresh
context. The application explicitly broadcasts auth changes and refetches provider
state on received AFD messages. The suite checks:

- Registration, invalid credentials, sign-in, React session/user rendering and
  restoration after reload; a separate browser context stays signed out.
- Actual HttpOnly cookie protection from `document.cookie`, SameSite=Lax and path
  attributes, cookie removal on sign-out and expiry, and independent replay of
  revoked or expired synthetic cookies against the provider.
- Cross-tab sign-in, sign-out and session renewal with BroadcastChannel, then with
  BroadcastChannel unavailable to exercise real localStorage `storage` events.
- Refresh-lock ownership across tabs: a non-owner cannot acquire or release an
  existing lock, and the next owner can acquire after release.
- Real wall-clock provider session renewal and expiry. The expiry case first
  observes Chromium remove the cookie while asserting that no provider request
  occurs, then refetches and verifies the signed-out hooks and expired-cookie
  rejection. It uses no fake timers, injected sessions, cookie shim or mocked
  provider endpoints.

Each run uses ephemeral loopback ports and synthetic accounts. Teardown closes
browser contexts, provider connections and servers and clears provider memory,
including after failed assertions. Session cookies and tokens are never written to
an evidence file. Startup, test and CI deadlines bound the run. The path-filtered
`Auth browser integration` workflow runs the same suite on Node 26 with a pinned
Playwright version and its matching Chromium. It is separate from `pnpm check`,
so the TypeScript gate does not require a downloaded browser binary.

This is local Chromium/provider evidence using HTTP with `Secure=false`. It does
not establish HTTPS Secure-cookie or cross-site SameSite enforcement, OAuth
callbacks, refresh of upstream OAuth tokens, simultaneous refresh-lock atomicity,
other browsers or Convex deployment behavior. Those deployment-specific checks
remain tracked in [#362](https://github.com/lushly-dev/afd/issues/362).

The additional [Better Auth HTTPS/OAuth fixture](hosted/better-auth/README.md)
uses a local test OAuth provider and SQLite-backed Better Auth. It exercises the
callback, Secure cookies and restart persistence without a hosted account. Its
child-process lifecycle, scratch-directory cleanup, loopback port allocation,
SQLite WAL/FK initialization and HTTP/HTTPS server helpers are exported from the
Node-only `@lushly-dev/afd-auth/testing` subpath (excluded from the browser
entries; `openTestSqliteDatabase` loads `node:sqlite` lazily for Node 22.13+ /
24+, while the other helpers run on Node 22.12+) so downstream Better Auth test
hosts (such as Loam's `@lushly-dev/loam-identity/testing`) share the same host
machinery. The
[Convex fixture](hosted/convex/README.md) bundles actual React/provider SDKs and
deployable backend functions; its local checks do not execute a Convex deployment.

After installing Chromium, run `pnpm test:hosted:local` from the repository root
on Node 24 or newer (`.nvmrc` pins 26). It also runs the durable REST/view-state lifecycle. Separate opt-in
commands `test:hosted:better-auth` and `test:hosted:convex` require the fixture's
explicit disposable-service configuration and fail preflight when it is missing.
See the [hosted verification handoff](https://github.com/lushly-dev/afd/blob/main/docs/operations/hosted-verification.md)
for local evidence, provisioning order, receipt requirements and cleanup. External
OAuth grants, deployment restart and actual Convex authentication remain pending
under #362; a local fixture pass does not close them.
