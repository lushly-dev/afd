# MCP resource subscriptions and change notifications

> **Goal**: Let an opt-in AFD MCP server announce that a resource changed
> (`notifications/resources/updated`) over MCP `2026-07-28` (`subscriptions/listen`) and legacy
> `2025-11-25` stdio (`resources/subscribe` / `resources/unsubscribe`), with authorization,
> revocation, and backpressure bounds, so Loam's mounted `ui://` views hear changes made outside
> Loam (`mount-notified`, closing [#4861](https://github.com/lushly-dev/afd/issues/4861)).

| Field | Value |
| --- | --- |
| Status | Active (approved 2026-12-12, decisions S1 to S5 accepted as recommended by the owner). See the [implementation plan](./STATUS.md#implementation-plan). |
| Author | The owner (drafted with Gemini 4 Neon) |
| Requested by | [Loam #4861](https://github.com/lushly-dev/afd/issues/4861) (remaining external-change half of D239 after [#4949](https://github.com/lushly-dev/afd/pull/4949)); under [Loam D15](../../../../endpoints/loam/docs/decisions.md), AFD server protocol capabilities land in AFD first, spec first, before Loam implements against them. |
| Packages | `spec/`, `packages/server`, `python/`, `packages/rust`, `packages/cpp`, `endpoints/loam` |
| Related | [`spec/mcp-resources.md`](../../../../spec/mcp-resources.md) (R1 to R6), [`spec/authorization.md`](../../../../spec/authorization.md) (M1, M3, M6), [`spec/context-fields.md`](../../../../spec/context-fields.md), [`spec/registry.md`](../../../../spec/registry.md), [MCP resources and skills](../../complete/mcp-resources-skills/mcp-resources-skills.proposal.md), [Loam phase 5 specification §9.3](../../../../endpoints/loam/docs/phases/5-copilot/spec.md#amended-2026-12-11-a-mounted-view-hears-that-its-app-changed-4861-d239) |

## Problem

An AFD app with its own `ui://` page runs in Loam as a mounted MCP server (D239).
[#4949](https://github.com/lushly-dev/afd/pull/4949) wired in-Loam changes: when the copilot,
another agent inside Loam, or the person elsewhere in the shell mutates the app through Loam, the
open view receives `dev.loam/eventsChanged: { kinds: ['mount-mutated'] }` and re-reads through its
own commands.

Changes made **outside** Loam are still invisible until the view reloads or polls:

- An external agent calls the mounted app's own Streamable HTTP MCP server directly.
- A CLI tool or another process edits files on disk that a local `stdio` app server watches.

To push a wakeup with no payload data, the app's MCP server must announce
`notifications/resources/updated` and Loam's mount must forward it as the reserved `mount-notified`
kind. Today [`spec/mcp-resources.md`](../../../../spec/mcp-resources.md#r1-opt-in-and-the-capability)
R1 forbids `capabilities.resources.subscribe: true` ("AFD servers push nothing") and R5 requires
`resources/subscribe` to answer `-32601` and modern `subscriptions/listen` to deliver no resource
notifications, so no AFD server can announce a resource change.

## Today

Verified against `main` at `c4296bda` on 2026-12-12.

| Layer | Current state |
| --- | --- |
| Contract (`spec/`) | `spec/VERSION` is `1.0` (core). `spec/registry.json` puts `resources-and-skills` at `1.1` (bumped when `mcp.resource-templates` landed in R5) and `authorization` at `1.1`. `spec/mcp-resources.md` R1 forbids `subscribe: true` and `listChanged: true`; R5 independently requires `-32601` for `resources/subscribe` and no modern resource notifications. Implementation-status tables in `spec/mcp-resources.md` and `docs/language-parity.md` are generated from `spec/capabilities/` by `pnpm capabilities:sync` and `pnpm spec-registry:sync`. |
| TypeScript (`packages/server`) | `@modelcontextprotocol/server` 2.4.0 implements `subscriptions/listen` on `createMcpHandler` (`ServerEventBus`, `handler.notify.resourceUpdated(uri)`, `maxSubscriptions`, `keepAliveMs`) and `serveStdio` (`StdioListenRouter`), plus `server.sendResourceUpdated` on legacy stdio. AFD's `resources.ts` hardcodes `resources: { subscribe: false, listChanged: false }` and enforces `ScopeView` and the per-request `authorize` hook (`#5020`) on protected HTTP (while stdio ignores HTTP bearer credentials and `authorize`, per M1 and `mcp-auth-resources.test.ts`). Legacy HTTP (`legacy: 'stateless'`) answers `GET` with `405`; the deprecated `/sse` + `/message` lane serves no resources. |
| Python (`python/src/afd/server`) | `mcp` 2.3.x serves `subscriptions/listen` on `2026-07-28`, exposes stateful Streamable HTTP by default (`stateless_http=False`), and serves resources on Streamable HTTP, deprecated SSE (`test_mcp_auth_resources.py`) and stdio. `sdk_advertise.py` forces `resources.subscribe = False` and `list_changed = False`, while `sdk_server.py`'s `SessionMCPServer` keeps the default listen handler whose `_honored_subset` echoes requested URIs without consulting that flag. Its `ListenHandler` caps buffered events per stream and closes on overflow. |
| Rust (`packages/rust/src/server`) | `rmcp` `3.9+` (`3.12.0` in `packages/rust/Cargo.lock`) dispatches modern `SubscriptionsListenRequest` via `accepted_subscription_filter` and `listen`, and legacy `subscribe` separately. AFD's `handler.rs` sets `ResourcesCapability::default()` (`subscribe: None`) and supplies no modern filter. |
| C++ (`packages/cpp/src/mcp_stdio`) | Hand-written dual-era stdio loop (no HTTP server); omits `subscribe` and answers `resources/subscribe` with `-32601`. |
| Loam (`endpoints/loam`) | `endpoints/loam/packages/sdk/src/index.ts` and `endpoints/loam/packages/kernel/src/late/events.ts` reserve `'mount-notified'`. `endpoints/loam/packages/kernel/src/late/mount-watch.ts` (`watch(instance, scope, listener)`) and `endpoints/loam/packages/kernel/src/late/shell-open.ts` deliver `dev.loam/eventsChanged: { kinds: ['mount-mutated'] }` to open `mounted-ui` slots. `endpoints/loam/packages/desktop/src-tauri/src/mounts.rs` + `notify.rs` bridge server notifications via `loam:mount` DOM events (`MESSAGE_MAX = 1 MiB`), while `endpoints/loam/packages/web/src/mount-desktop.ts` waits on `mount_send`'s 120 s request-response deadline. `endpoints/loam/packages/host/src/relay/` rejects `GET` with `405` and allowlists `resources/list`, `resources/templates/list`, and `resources/read`, not `subscriptions/listen`. |

Key TypeScript SDK constraint: `@modelcontextprotocol/server` 2.4.0's built-in `listenRouter`
(HTTP) and `StdioListenRouter` (stdio) intercept `subscriptions/listen` before any `Server`
handler runs, do **not** run AFD's `ScopeView`, `authorize`, `canSubscribe`, `skill://`, or URI-count
checks, send an empty acknowledgment and immediate close instead of `-32602` when nothing is
honored, have no per-stream graceful-close handle (`request.signal` abort closes abruptly without
`SubscriptionsListenResult`, whereas `closeAll()` tears down every stream), and enqueue events
without checking per-stream queue depth. Therefore AFD's TypeScript lane will not delegate raw
`subscriptions/listen` to the SDK routers: it will serve `subscriptions/listen` itself over an
AFD-internal subscription event bus on HTTP (with per-stream authorization, revocation, graceful
expiry, and queue bounds) and intercept/gate `subscriptions/listen` and legacy `resources/subscribe`
/ `resources/unsubscribe` on stdio before `serveStdio`.

## Proposal

### 1. Opt-in capability and server API (AFD)

Subscriptions are strictly opt-in. A server with only a `SkillCatalog` (skills are fixed at build
time, S2) or a `ResourceProvider` that does not opt in stays unchanged (`subscribe: false`,
`resources/subscribe` → `-32601`, modern `subscriptions/listen` honors no resource subscriptions).
`resources.listChanged` stays `false`.

A server opts in by enabling subscriptions on its resource provider (or server options) and gains a
handle to emit change notices for a URI:

```ts
// Conceptual interface (TypeScript shape; idiomatic equivalents in Python, Rust, C++)
export interface ResourceSubscriptionCaller extends ResourceCaller {
	/**
	 * Validated declared context fields read from the subscription request's `_meta`
	 * (`spec/context-fields.md`), e.g. `dev.loam/scope` on mounted Loam views. On protected HTTP,
	 * `canSubscribe` MUST verify `credentials` authorize any claimed context field rather than
	 * trusting `_meta` alone.
	 */
	readonly contextFields?: Readonly<Record<string, unknown>>;
}

export interface ResourceSubscriptionConfig {
	readonly enabled: true;
	/** Optional per-caller check for a URI before acknowledging or subscribing. */
	canSubscribe?(
		uri: string,
		caller: ResourceSubscriptionCaller
	): boolean | Promise<boolean>;
	/** Cap on concurrent open subscriptions on this server (default: 256). */
	readonly maxSubscriptions?: number;
	/** Maximum URIs in one subscriptions/listen request (default: 64). */
	readonly maxUrisPerSubscription?: number;
	/** Maximum lifetime of an HTTP subscription stream in ms (default: 15 minutes). */
	readonly maxStreamLifetimeMs?: number;
	/** Maximum pending notifications queued per open stream before closing (default: 64). */
	readonly maxPendingEvents?: number;
}

/** Issuer-bound principal selector (matches `principal-binding.ts` / RFC 7519 §4.1.2). */
export interface ResourceAudiencePrincipal {
	readonly issuer: string;
	readonly subject?: string;
	readonly clientId?: string;
}

/**
 * Serializable audience descriptor safe across multi-process pub/sub buses.
 * Validation fails closed (throws synchronously) on an empty descriptor `{}`, empty arrays, or a
 * principal entry missing `issuer` or missing both `subject` and `clientId`. Multiple present
 * fields combine with logical AND; `scopes` matches OAuth `credentials.scopes`; callers without
 * `credentials` never match a credential-based descriptor.
 */
export interface ResourceUpdateAudienceDescriptor {
	readonly principals?: readonly ResourceAudiencePrincipal[];
	readonly scopes?: readonly string[];
}

export type ResourceAudienceSelector =
	| ResourceUpdateAudienceDescriptor
	| ((caller: ResourceSubscriptionCaller) => boolean);

export interface ResourceUpdateOptions {
	/**
	 * Optional audience filter when a URI's content varies per caller (`ResourceCaller`).
	 * A serializable {@link ResourceUpdateAudienceDescriptor} works in-process and over an
	 * AFD-internal multi-process bus envelope (stripped before wire emission). A function
	 * predicate `(caller: ResourceSubscriptionCaller) => boolean` is permitted only with the
	 * default in-process bus and throws synchronously (fail closed) if a custom multi-process bus
	 * is configured. Omitted only for changes shared by every authorized reader of `uri`.
	 */
	readonly audience?: ResourceAudienceSelector;
}

// Emitted on the server handle / handler returned by createMcpServer / createMcpHandler:
server.notifyResourceUpdated(uri: string, options?: ResourceUpdateOptions): void;
// Optional explicit revocation trigger to drop matching open HTTP streams immediately (same
// serializable-descriptor vs in-process-only function-predicate fail-closed rule as `audience`):
server.revokeResourceSubscriptions?(selector: ResourceAudienceSelector): void;
```

- **Fail-fast URI validation:** `notifyResourceUpdated(uri, options)` validates `uri` against R2
  (non-empty absolute URI with a scheme, no whitespace/control characters) and rejects `skill://`
  by **throwing synchronously** (matching R2/R5 fail-fast checks). For a valid non-`skill://` URI
  with no matching listener, it is a safe no-op.
- **Per-caller privacy:** When two authorized callers can read the same fixed URI but receive
  caller-specific content (as tested in `packages/server/src/mcp-auth-resources.test.ts`),
  URI-only publication would disclose one caller's activity to another. A publisher either restricts
  URI-only calls to changes shared by every authorized reader of that URI, or supplies `audience` so
  the server delivers only to matching subscribers.
- **Multi-process HTTP deployments** may supply a shared AFD-internal subscription event bus (an
  adapter carrying `{ uri, audience?: ResourceUpdateAudienceDescriptor }`, distinct from
  `@modelcontextprotocol/server`'s raw `ServerEvent.params` which is forwarded verbatim to the wire)
  so an out-of-process worker or sibling instance can publish updates without leaking audience
  metadata onto the wire. Supplying a non-serializable function `audience` predicate with a custom
  bus throws synchronously (fail closed).
- **No payload data:** `notifications/resources/updated` carries only `{ uri }` (plus
  `_meta["io.modelcontextprotocol/subscriptionId"]` on `2026-07-28`), never document contents,
  command names, diffs, or actor identities.

### 2. Wire protocol by era and transport (spec RS2)

| Era & transport | `capabilities.resources.subscribe` | Wire mechanism |
| --- | --- | --- |
| Modern `2026-07-28`, Streamable HTTP (`POST /mcp`) | `true` when opted in | `POST /mcp` (`Mcp-Method: subscriptions/listen`, no `Mcp-Name`) with `params: { notifications: { resourceSubscriptions: [uri, ...] }, _meta: <2026-07-28 envelope> }`. Upgrades to SSE, sends `notifications/subscriptions/acknowledged` with `params: { notifications: { resourceSubscriptions: [...] }, _meta: { "io.modelcontextprotocol/subscriptionId": id } }`, delivers `notifications/resources/updated` (`params: { uri, _meta: { "io.modelcontextprotocol/subscriptionId": id } }`), and closes gracefully with `SubscriptionsListenResult` (`{ resultType: "complete", _meta: { "io.modelcontextprotocol/subscriptionId": id, "io.modelcontextprotocol/serverInfo": ... } }`). Client tears down by aborting the HTTP stream. |
| Modern `2026-07-28`, stdio | `true` when opted in | Same `subscriptions/listen` request, `params.notifications` acknowledgment, `notifications/resources/updated`, and graceful `SubscriptionsListenResult` over stdio. Client tears down by sending `notifications/cancelled` referencing the listen request id. |
| Legacy `2025-11-25`, stdio | `true` when opted in | Stateful connection: `resources/subscribe` (`{ uri }`) and `resources/unsubscribe` (`{ uri }`), answering `{}` on success or `-32602` (`data.uri`) for invalid/forbidden URIs, delivering `notifications/resources/updated` (`{ uri }`) only while subscribed. |
| Legacy `2025-11-25`, HTTP (stateless or stateful) | `false` (always) | TypeScript's stateless legacy HTTP answers `GET` with `405`; Python's stateful Streamable HTTP keeps `subscribe: false` and `-32601` for HTTP parity so modern `2026-07-28` `subscriptions/listen` is the single HTTP subscription mechanism (Decision S1). |
| Deprecated `/sse` + `/message` (`2024-11-05`) | Not declared / `false` | Existing resource support (none in TS; `resources/list` and `resources/read` in Python) is preserved unchanged; subscriptions are not added on deprecated SSE. |

### 3. Authorization, revocation and bounds (spec RS3–RS5 / `spec/authorization.md` M1, M3, M6)

1. **Protected HTTP vs trusted stdio (M1):**
   - On **protected HTTP** (including host-admitted requests), `subscriptions/listen` MUST run
     bearer token verification, `ScopeView` scope enforcement, and the `authorize` hook before
     acknowledging or opening a stream. Missing or insufficient credentials fail closed before any
     subscription state is created.
   - On **stdio**, M1 exempts stdio from HTTP bearer credentials and the HTTP `authorize` hook
     (`packages/server/src/mcp-auth-resources.test.ts`). Stdio is a trusted local transport: it
     still validates declared context fields from `_meta` into `caller.contextFields` (never
     passing `{}` when declared fields are sent), enforces `skill://` rejection, URI-count and
     capacity bounds, and calls `canSubscribe(uri, caller)` when the provider supplies one.
   - On **protected HTTP**, validated declared context fields from `_meta` are also populated on
     `caller.contextFields`, and `canSubscribe` MUST verify that `caller.credentials` authorize any
     claimed context/scope rather than trusting `_meta` alone.
2. **Per-URI authorization:**
   - `skill://` URIs are never subscribable (skills are immutable, S2).
   - If `canSubscribe` is provided, it decides whether `caller` may subscribe to `uri`.
   - Otherwise, on protected or credentialed HTTP (`authConfigured === true || caller.credentials !== undefined`, matching `packages/server/src/resources.ts`) when a `ResourceProvider` omits `canSubscribe`, the server fails closed unless `uri` is in `provider.list(caller)` — preventing an authorized or host-admitted caller from subscribing to another caller's unlisted template URI (Decision S2).
   - On `subscriptions/listen`, unauthorized or `skill://` URIs are omitted from the acknowledged
     `params.notifications.resourceSubscriptions` (and never delivered). Any `subscriptions/listen`
     request resulting in zero honored subscriptions (including absent or empty
     `resourceSubscriptions`, or when every requested URI was unauthorized or `skill://`) MUST NOT
     hold an open stream or consume a `maxSubscriptions` slot: the server answers `-32602`
     immediately. On legacy stdio `resources/subscribe`, an invalid or forbidden URI answers
     `-32602` with `data.uri` (matching R4's indistinguishable-from-absent rule).
3. **Revocation while a token is still valid:**
   - Admission-time authorization plus expiry alone lets a removed member or disconnected agent keep
     receiving notices while their JWT remains unexpired (`mcp-auth-resources.test.ts`).
   - On protected HTTP with an `authorize` hook (or explicit `revokeResourceSubscriptions`), the
     server MUST suppress subsequent delivery after revocation — by re-running `authorize` before
     delivering a matching update (or invalidating matching open streams immediately on revocation)
     and closing the revoked stream cleanly without emitting the update.
4. **Bounded stream lifetime and token expiry (matching units):**
   - `credentials.expiresAt` is epoch seconds (`spec/authorization.md` M3) while
     `maxStreamLifetimeMs` is milliseconds. An HTTP `subscriptions/listen` stream MUST end
     gracefully (`SubscriptionsListenResult`) no later than
     `min(maxStreamLifetimeMs, max(0, credentials.expiresAt * 1000 - nowMs))` when `expiresAt` is
     present (and `maxStreamLifetimeMs` otherwise). A token already past `expiresAt` (even inside
     M3's clock-skew window) is refused or closed immediately rather than holding a stream open.
5. **Capacity and slow-reader backpressure:**
   - Enforce `maxSubscriptions` per server (returning `-32603` before ack when full), a
     per-principal cap on protected HTTP, and `maxUrisPerSubscription` (`-32602` when exceeded).
   - Enforce a bounded per-stream pending queue (`maxPendingEvents`, default 64, and/or byte
     budget, matching Python 2.3's `ListenHandler`). If a slow reader overflows its pending queue,
     the server closes that stream and frees its slot rather than buffering unboundedly.

### 4. Loam integration (`mount-notified`, closing #4861)

Loam's phase 5 §9.3 already defines the wakeup contract for mounted `ui://` views:
`ui/notifications/host-context-changed` carrying `'dev.loam/eventsChanged': { kinds: [...] }` with
no command, URI, actor, or data.

1. **Negotiation and mechanism selection:** During mounted discovery, Loam records negotiated era,
   transport kind, and `capabilities.resources.subscribe === true`. It selects
   `subscriptions/listen` on modern `2026-07-28` (HTTP or stdio), `resources/subscribe` /
   `resources/unsubscribe` on legacy `2025-11-25` stdio, and no subscription on legacy HTTP or when
   `subscribe` is not advertised.
2. **Slot-scoped routing and project isolation (T32 / phase 5 §9.3 item 4):**
   - External `notifications/resources/updated` carries only `{ uri }` and no `ScopeV1`, so it is
     **not** broadcast through `MountWatch.changed(instance, scope)` (which filters by a trusted
     journal scope). Instead, accepted external notifications route directly to the live
     `mounted-ui` slot that owns the acknowledged watch, and `ViewBroker` / `ViewHost` gain
     explicit `resources/subscribe` and `resources/unsubscribe` routes (Decision S3).
   - **Trusted scope binding:** Before forwarding a slot's watch URI upstream, Loam binds the watch
     to `(mounted instance, signed-in person, slot's permitted ScopeV1)`: the slot's trusted scope
     is passed in the upstream request's declared `_meta` context field so a scope-aware mounted
     server's `canSubscribe` refuses URIs outside that project (and on Step 2b's hosted relay, the
     relay enforces per-person and per-scope URI authorization before forwarding). A watch for
     another project on the same mounted instance is refused rather than leaking timing.
   - **Rate bounds and teardown:** Subscribe/unsubscribe requests from the `ui://` iframe are
     rate-limited per window (parallel to `SLOT_READS` in
     `endpoints/loam/packages/kernel/src/late/shell-open.ts`), capped per slot (e.g. 16 URIs), and
     debounced before replacing an HTTP `2026-07-28` `subscriptions/listen` stream. Closing the
     slot, changing scope, or signing out cancels the upstream watch immediately.
3. **Transports and reconnection:**
   - **Local HTTP (`endpoints/loam/packages/web/src/mount.ts`):** Opens `POST mounts/<instance>/mcp`
     with `subscriptions/listen`, reads `notifications/resources/updated` from the SSE stream
     (bounded per event), and aborts the HTTP request on teardown.
   - **Desktop (`endpoints/loam/packages/web/src/mount-desktop.ts` +
     `endpoints/loam/packages/desktop/src-tauri/src/mounts.rs`):** Both desktop **modern stdio**
     and desktop **HTTP** use an acknowledgment-based subscription lifecycle (separate from
     `mount_send`'s 120 s request-response timeout): a watch settles on
     `notifications/subscriptions/acknowledged`, survives past the ordinary request deadline while
     other commands execute concurrently, delivers `notifications/resources/updated` via
     `loam:mount` (`notify.rs`, bounded by `MESSAGE_MAX`), and releases its state on
     `notifications/cancelled` (modern stdio), `resources/unsubscribe` (legacy stdio), or HTTP
     stream abort.
   - **Hosted relay (`endpoints/loam/packages/host/src/relay/`):** Addressed in Step 2b per
     Decision S4 (allowlisting `subscriptions/listen` on `views = true` mounts with per-person and
     per-scope URI authorization, per-session stream caps, and token-expiry teardown).
   - **Reconnect on both graceful close and unexpected disconnect:** When an open subscription ends
     either gracefully (`SubscriptionsListenResult`) or unexpectedly (network drop / restart) while
     the slot remains open and the same person stays signed in, Loam reauthorizes and re-listens
     with bounded backoff, and emits one `'mount-notified'` wakeup after re-acknowledgment so the
     view re-reads to cover any change missed during the gap.
4. **Delivery to the view:** Each accepted `notifications/resources/updated` for the slot's active
   watch coalesces bursts (microtask / bounded minimum interval, e.g. 100 ms) into
   `ui/notifications/host-context-changed` with
   `'dev.loam/eventsChanged': { kinds: ['mount-notified'] }`. The view re-reads via its commands.

## Spec changes (Step 0, after approval)

| File | Change |
| --- | --- |
| New `spec/resource-subscriptions.md` | Normative rules for the new opt-in `resource-subscriptions` `1.0` profile (**RS1–RS6**): opt-in `capabilities.resources.subscribe`, wire shapes and era/transport matrix, `notifyResourceUpdated` (including serializable `ResourceUpdateAudienceDescriptor` and fail-closed function-predicate rule on multi-process buses), `ResourceSubscriptionCaller` with validated declared context fields, revocation suppression, epoch-second expiry bound, and slow-reader queue caps. |
| [`spec/mcp-resources.md`](../../../../spec/mcp-resources.md) | Update **R1** and **R5** (`Subscriptions` bullet) so their `-32601` / no-notifications rules apply when the `resource-subscriptions` profile is not opted in, and cross-reference `spec/resource-subscriptions.md`. `resources-and-skills` stays at version `1.1`. |
| [`spec/context-fields.md`](../../../../spec/context-fields.md) | Specify reading and validating declared context fields from `_meta` on `subscriptions/listen` and legacy stdio `resources/subscribe` (into `ResourceSubscriptionCaller.contextFields`), with the protected-HTTP rule that `credentials` must still authorize any claimed scope. |
| [`spec/authorization.md`](../../../../spec/authorization.md) | Update **M6** ("Other methods") to cover protected HTTP `subscriptions/listen` (request auth, per-URI fail-closed check, revocation suppression, epoch-second expiry bound) while preserving M1's stdio exemption. |
| [`spec/registry.json`](../../../../spec/registry.json) | Keep Core at `spec/VERSION` `1.0` and `resources-and-skills` at `1.1` (preserving all four languages' existing `contract-advertisement` sync tests). Register the new opt-in profile `resource-subscriptions` (`version: "1.0"`) owning `spec/resource-subscriptions.md`, `spec/vectors/resource-subscriptions.json`, and capability `mcp.resource-subscriptions`. Each language advertises `resource-subscriptions: "1.0"` only once its step ships. |
| `spec/capabilities/catalog.json` & `spec/capabilities/{typescript,python,rust,cpp}.json` | Add `mcp.resource-subscriptions` (`planned` in all four manifests in Step 0), then run `pnpm capabilities:sync` and `pnpm spec-registry:sync` to regenerate tables across `spec/*.md` and `docs/language-parity.md` (never hand-editing generated regions). |
| New `spec/vectors/resource-subscriptions.json` & `scripts/check-vector-drift.mjs` | Hand-written cases owned by `resource-subscriptions` `1.0`: opt-in capability advertisement, invalid/`skill://` URI refusal, `maxUrisPerSubscription` bound, zero-honored-subscription `-32602` refusal, unauthorized URI omission, declared context-field validation on subscription requests, and issuer-bound audience descriptor fail-closed validation. Register `'resource-subscriptions.json': { kind: 'authored' }` in `VECTOR_MANIFEST` inside `scripts/check-vector-drift.mjs`. |
| `.changeset/` (`afd-spec` patch fragment) | Record additive `resource-subscriptions` `1.0` profile (`spec/VERSION` stays `1.0`). |

## Implementation plan and exit criteria

| Step | Scope | Deliverable | Exit criterion |
| --- | --- | --- | --- |
| 0 | `spec/` | Add `spec/resource-subscriptions.md` and `spec/vectors/resource-subscriptions.json`; amend `spec/mcp-resources.md` (R1, R5), `spec/context-fields.md`, `spec/authorization.md` (M6), `spec/registry.json` (new `resource-subscriptions` `1.0` profile, leaving `resources-and-skills` at `1.1`), and `spec/capabilities/*`; regenerate tables (`pnpm capabilities:sync`, `pnpm spec-registry:sync`); promote this proposal to `active/`. | Spec reviewed; `pnpm check:capabilities`, `pnpm check:spec-registry`, `alfred`, and all four languages' existing `contract-advertisement` and `mcp-resources.json` suites pass unchanged; decisions S1 to S5 recorded. |
| 1 | TypeScript (`packages/server`) | Opt-in resource subscriptions on `createMcpServer`, `createMcpHandler`, and `serveModernStdio`; `notifyResourceUpdated` (with serializable `audience` and fail-closed function-predicate check on custom buses) and `revokeResourceSubscriptions`; AFD-owned `subscriptions/listen` handler (HTTP + stdio) and legacy stdio `resources/subscribe`/`unsubscribe` passing validated declared context fields into `ResourceSubscriptionCaller`; advertise `resource-subscriptions: "1.0"` in `TS_SUPPORTED_PROFILES`; update `spec/capabilities/typescript.json` and changeset. | Modern HTTP SSE + modern stdio + legacy stdio tests pass; legacy HTTP stays `subscribe: false` / `-32601`; two-authorized-readers-same-URI audience isolation, fail-closed function predicate on custom bus, declared context-field delivery on HTTP + stdio, revocation between ack and update, token-expiry graceful close, slow-reader queue overflow, and `spec/vectors/resource-subscriptions.json` all pass; non-opted-in servers unchanged. |
| 2a | Loam (`endpoints/loam`, closes `#4861` for local/desktop) | Slot broker `resources/subscribe`/`unsubscribe` (rate-limited, scope-bound via `dev.loam/scope` `_meta` context field), local HTTP and desktop stdio/HTTP acknowledgment-based subscription lifecycle (survives 120 s deadline, concurrent commands, reconnect + re-read after graceful close or disconnect), coalesced `'mount-notified'` wakeup, phase 5 §9.3 & T32 spec amendment, and end-to-end Chromium + unit tests. | External mutation on a mounted AFD server updates an open `ui://` view without reload; same-instance different-project watch is refused via `canSubscribe` checking `caller.contextFields`; sign-out, slot-close, rate-limit, and disconnect-recovery tests pass. |
| 2b | Loam hosted relay (`endpoints/loam/packages/host`) | Allowlist `subscriptions/listen` on `views = true` mounts with per-person/per-scope URI authorization, per-session stream caps, and token-expiry teardown (per Decision S4). | Hosted relay unit and `test:hosted` tests pass for authorized updates, cross-project/cross-person refusal, and stream cap/expiry teardown. |
| 3 | Parity (Python, Rust, C++) | Standalone follow-up issues per language: Python (`mcp` 2.3 `subscriptions/listen`, fixing default `_honored_subset` opt-out parity and testing both opt-in/opt-out states), Rust (`rmcp` `3.9+` / `3.12.0` `accepted_subscription_filter`/`listen` + legacy `subscribe`), C++ (`afd::mcp_stdio` modern `subscriptions/listen` + legacy `resources/subscribe`). | Each language loads `spec/vectors/resource-subscriptions.json`, passes transport + opt-in/opt-out tests, advertises `resource-subscriptions: "1.0"`, and updates its `spec/capabilities/<lang>.json` manifest. |

## Decisions (approved 2026-12-12)

All five decisions were accepted as recommended by the owner on 2026-12-12.

| # | Question | Decision |
| --- | --- | --- |
| S1 | **Which eras and transports support subscriptions?** | Modern `2026-07-28` (`subscriptions/listen`) on HTTP and stdio, plus legacy `2025-11-25` (`resources/subscribe` / `unsubscribe`) on stateful stdio only. Legacy HTTP (both TS stateless and Python stateful) and deprecated SSE stay `subscribe: false` / `-32601` (preserving Python's existing `resources/list`/`read` over SSE unchanged) so modern `2026-07-28` `subscriptions/listen` is the single HTTP subscription mechanism. |
| S2 | **Per-URI authorization default on protected or credentialed HTTP?** | Fail closed: whenever `authConfigured === true` or `caller.credentials !== undefined` on HTTP (including host-admitted lanes) and `canSubscribe` is omitted, allow subscribing only to URIs present in `provider.list(caller)` (refusing unlisted template URIs until `canSubscribe` explicitly authorizes them). Stdio stays exempt from HTTP bearer auth per M1. |
| S3 | **How does a mounted `ui://` view in Loam name what URI(s) to watch?** | Expose rate-limited `resources/subscribe` and `resources/unsubscribe` on the slot broker (bounded to the slot's own instance, non-`skill://` URIs, max 16 per slot, debounced stream replacement on HTTP, with the slot's trusted `ScopeV1` bound on the upstream subscription so another project's URI on the same instance is refused), waking only that live slot with `dev.loam/eventsChanged: { kinds: ['mount-notified'] }`. |
| S4 | **Hosted relay in Step 2a or Step 2b?** | Ship Step 2a (local HTTP + desktop stdio/HTTP) first to unblock local/desktop apps like #4861's image editor quickly, and land hosted relay `subscriptions/listen` streaming (with per-person/per-scope URI authorization and stream caps) as Step 2b so the hosted security review stays focused. |
| S5 | **Is `resources/list_changed` in scope?** | No. Keep `listChanged: false` (R3's fixed, cacheable resource list stays unchanged). |

## Out of scope

- `notifications/tools/list_changed`, `notifications/resources/list_changed`, and
  `notifications/prompts/list_changed`.
- Carrying resource contents, diffs, command names, or actor metadata inside
  `notifications/resources/updated`.
- Adding resource subscriptions to legacy `2025-11-25` HTTP or deprecated `2024-11-05` SSE.
- Wrapper helpers on `@lushly-dev/afd-client` (`packages/client`); tests and Loam transports use
  `@modelcontextprotocol/client` / `MountTransport` directly.
- Durable/replayed subscription cursors or missed-event catch-up buffers (MCP
  `notifications/resources/updated` is a live wakeup only; after reconnect the client re-reads
  through its commands or `resources/read`).
- Forwarding `mount-notified` into the durable kernel `event` table for `event-list` (native Violet
  plugins can adopt `mount-notified` on `event-list` later without changing the `MountTransport`
  contract).

## Sources

- Installed `@modelcontextprotocol/server` 2.4.0 (`createMcpHandler`, `ServerEventBus`,
  `ServerNotifier.resourceUpdated`, `listenRouter`, `serveStdio` `StdioListenRouter`) and
  `@modelcontextprotocol/core` 2.4.0 (`SubscriptionsListenRequestSchema`,
  `SubscriptionsAcknowledgedNotificationSchema`, `SubscriptionsListenResultSchema`).
- Installed `@modelcontextprotocol/client` 2.4.0 (`Client.listen`, `subscribeResource`,
  `unsubscribeResource`).
- [`spec/mcp-resources.md`](../../../../spec/mcp-resources.md) (R1–R6, S1–S8),
  [`spec/authorization.md`](../../../../spec/authorization.md) (M1, M3, M6),
  [`spec/registry.json`](../../../../spec/registry.json),
  [`spec/capabilities/README.md`](../../../../spec/capabilities/README.md).
- [`endpoints/loam/docs/phases/5-copilot/spec.md`](../../../../endpoints/loam/docs/phases/5-copilot/spec.md#amended-2026-12-11-a-mounted-view-hears-that-its-app-changed-4861-d239)
  (§9.3, #4861 / #4949, D239).
- [lushly-dev/afd#4861](https://github.com/lushly-dev/afd/issues/4861) and
  [lushly-dev/afd#4949](https://github.com/lushly-dev/afd/pull/4949).
