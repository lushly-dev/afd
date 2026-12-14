# MCP resource subscriptions

Profile: `resource-subscriptions`. This page belongs to the `resource-subscriptions` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. A server claims it when it opts into MCP resource change notifications
(`notifications/resources/updated`) on a resource provider (RS1).

The `resource-subscriptions` profile layers on top of the
[`resources-and-skills`](./mcp-resources.md) profile (and interacts with
[`authorization`](./authorization.md) and [declared context fields](./context-fields.md) when
configured). It is strictly opt-in: a server without it stays unchanged under
[`mcp-resources.md`](./mcp-resources.md) R1 and R5.

Every rule here is normative. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119. The
[MCP resource subscriptions proposal](../docs/features/active/mcp-resource-subscriptions/mcp-resource-subscriptions.proposal.md)
records owner decisions S1 to S5, and progress is tracked in its
[status](../docs/features/active/mcp-resource-subscriptions/STATUS.md).

The wire rules follow the MCP specification
[2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) (`subscriptions/listen`,
`notifications/subscriptions/acknowledged`, `notifications/resources/updated`,
`SubscriptionsListenResult`) and legacy MCP `2025-11-25` (`resources/subscribe`,
`resources/unsubscribe`, `notifications/resources/updated`) on stateful stdio.

## Terms

| Term | Meaning |
| --- | --- |
| Resource subscription | A server-acknowledged watch binding one active stream (MCP `2026-07-28`) or stateful stdio connection (MCP `2025-11-25`) to one or more resource URIs |
| Subscription caller (`ResourceSubscriptionCaller`) | The caller metadata passed to `canSubscribe` and audience predicates: verified `credentials` (when present, [M4](./authorization.md#m4-credentials)), `actor` (when present), and validated declared `contextFields` ([`context-fields.md`](./context-fields.md)) |
| Host authorizer (`authorize`) | An optional host-supplied callback on protected HTTP taking verified `credentials` (M4) and returning allow or refuse, evaluated at HTTP admission and re-checked before delivering matching updates (RS3, RS5) |
| Audience descriptor (`ResourceUpdateAudienceDescriptor`) | A serializable principal- and/or scope-based filter restricting delivery of a resource update to matching subscribers when a URI's content varies per caller |
| Audience selector (`ResourceAudienceSelector`) | Either a `ResourceUpdateAudienceDescriptor` or an in-process predicate `(caller: ResourceSubscriptionCaller) => boolean` |

## RS1. Opt-in, capability, and contract advertisement

- **Strictly opt-in.** Resource subscriptions **MUST** be off by default. A server opts in only
  when configured with both a resource provider and an explicit subscription configuration
  (`enabled: true` or the language's idiomatic equivalent). Where a language accepts subscription
  configuration as a separate server option, enabling subscriptions without a `ResourceProvider`
  (including a skills-only server or a server with no resources) **MUST** fail construction with an
  error naming the option rather than silently staying off.
- **Skills-only and non-opted-in servers.** A server with only a `SkillCatalog` (skills are fixed
  at build time, [`mcp-resources.md`](./mcp-resources.md#s2-the-catalog-and-its-checks) S2), or
  with a `ResourceProvider` that does not opt in, **MUST NOT** set
  `capabilities.resources.subscribe` to `true`, **MUST NOT** advertise `resource-subscriptions` in
  `_meta["dev.afd/contract"].profiles`, and **MUST** keep [`mcp-resources.md`](./mcp-resources.md)
  R1 and R5 behavior (`resources/subscribe` answers `-32601`, and modern `subscriptions/listen`
  honors no resource subscriptions).
- **`listChanged` stays `false`.** `capabilities.resources.listChanged` **MUST** remain `false` or
  omitted (Decision S5). Servers claiming this profile **MUST NOT** emit
  `notifications/resources/list_changed`.
- **Capability and contract advertisement.** When a server opts in and the language implements this
  profile in full, on supported era/transport combinations (RS2) it **MUST** advertise:
  - `capabilities.resources.subscribe: true` in `server/discover` and `initialize`; and
  - `"resource-subscriptions": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles`
    ([`tool-strategies.md#contract-advertisement`](./tool-strategies.md#contract-advertisement)).

  On excluded transports (legacy `2025-11-25` HTTP and deprecated `2024-11-05` SSE, RS2), the
  server **MUST** keep `capabilities.resources.subscribe` `false` or omitted and **MUST NOT**
  advertise `resource-subscriptions` in `_meta["dev.afd/contract"].profiles`.
- **Configuration validation at construction.** Every numeric bound in the subscription
  configuration **MUST** be a positive finite integer (`>= 1`) when provided, or server
  construction **MUST** fail with an error naming the setting:

| Option | Default | Meaning |
| --- | --- | --- |
| `maxSubscriptions` | `256` | Maximum concurrent open subscription slots on this server (RS2 defines one slot per era) |
| `maxSubscriptionsPerPrincipal` | `16` | Maximum concurrent open HTTP subscription slots for one authenticated principal |
| `maxUrisPerSubscription` | `64` | Maximum URIs accepted in one `subscriptions/listen` request |
| `maxStreamLifetimeMs` | `900000` (15 minutes) | Maximum lifetime of one HTTP `subscriptions/listen` stream, in milliseconds |
| `maxPendingEvents` | `64` | Maximum pending notifications buffered per open stream before closing a slow reader |

## RS2. Wire protocol by era and transport

| Era & transport | `capabilities.resources.subscribe` | Wire mechanism |
| --- | --- | --- |
| Modern `2026-07-28`, Streamable HTTP (`POST /mcp`) | `true` when opted in | `POST /mcp` (`Mcp-Method: subscriptions/listen`, no `Mcp-Name`) upgrades to SSE, acknowledges honored URIs with `notifications/subscriptions/acknowledged`, streams `notifications/resources/updated`, and ends gracefully with `SubscriptionsListenResult`. Client tears down by aborting the HTTP stream. |
| Modern `2026-07-28`, stdio | `true` when opted in | Same `subscriptions/listen` request, `notifications/subscriptions/acknowledged`, `notifications/resources/updated`, and graceful `SubscriptionsListenResult` over stdio. Client tears down by sending `notifications/cancelled` referencing the `subscriptions/listen` request `id`. |
| Legacy `2025-11-25`, stdio | `true` when opted in | Stateful connection: `resources/subscribe` (`{ uri }`) and `resources/unsubscribe` (`{ uri }`), answering `{}` on success or `-32602` (`data.uri`) on invalid/forbidden URIs, delivering `notifications/resources/updated` (`{ uri }`) only while subscribed. |
| Legacy `2025-11-25`, HTTP (stateless or stateful) | `false` or omitted | Subscriptions are not supported (Decision S1). `resources/subscribe` and `resources/unsubscribe` answer `-32601`. Stateless legacy HTTP keeps `GET` → `405`; stateful legacy HTTP keeps `subscribe: false` so modern `2026-07-28` `subscriptions/listen` is the single HTTP subscription mechanism. |
| Deprecated `2024-11-05`, `/sse` + `/message` | `false` or omitted | Existing resource support (such as Python's `resources/list` and `resources/read`) is preserved unchanged; subscriptions are not supported (Decision S1) and `resources/subscribe` answers `-32601`. |

### Modern `2026-07-28` (`subscriptions/listen`)

- **Request shape:**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "subscriptions/listen",
    "params": {
      "notifications": {
        "resourceSubscriptions": ["ui://app/doc/1"]
      },
      "_meta": {}
    }
  }
  ```
  On Streamable HTTP, the request carries `Mcp-Method: subscriptions/listen`, no `Mcp-Name`, and an
  `Accept` header admitting `text/event-stream` (including `application/json, text/event-stream`).
- **Subscription identifier (`io.modelcontextprotocol/subscriptionId`):**
  `_meta["io.modelcontextprotocol/subscriptionId"]` on `notifications/subscriptions/acknowledged`,
  `notifications/resources/updated`, and `SubscriptionsListenResult` **MUST** equal the
  `subscriptions/listen` JSON-RPC request's `id` verbatim (preserving its exact string or integer
  value), as MCP `2026-07-28` clients correlate listen streams by request `id`.
- **Admission order (error precedence):** A `subscriptions/listen` request is evaluated in this
  exact order so invalid or unauthorized requests never consume or reveal server capacity:
  1. **Protected HTTP authorization and token expiry** (RS3, RS5): bearer verification (HTTP 401),
     `requiredScopes` (HTTP 403), host authorizer hook (HTTP 403 / authorization refusal), and
     immediate token-expiry check `credentials.expiresAt * 1000 <= nowMs` (HTTP 401
     `invalid_token`, [M5](./authorization.md#m5-401-and-403), or JSON-RPC `-32602` on a
     host-admitted lane without a bearer HTTP 401 challenge, RS5).
  2. **Request parameter, URI syntax, and declared context-field validation** (JSON-RPC `-32602`):
     `params.notifications.resourceSubscriptions` **MUST** be a non-empty array of strings whose
     raw length (counted before deduplication) does not exceed `maxUrisPerSubscription`; every
     element **MUST** be a syntactically valid URI under
     [`mcp-resources.md`](./mcp-resources.md#r2-resource-entries) R2 (non-empty absolute URI with a
     scheme and no whitespace or control characters); and any declared context fields in
     `params._meta` **MUST** pass RS3 validation.
  3. **Per-URI admission and deduplication:**
     - `skill://` refusal compares the URI scheme **ASCII case-insensitively** (RFC 3986 §3.1,
       refusing `skill://`, `SKILL://`, and mixed case). All other URI matching and deduplication
       compare exact strings (R2: no normalization, no case folding).
     - Duplicate URIs in one request **MUST** be deduplicated keeping first-seen order.
     - Syntactically valid `skill://` URIs and URIs refused by RS3 per-URI admission **MUST** be
       omitted from the honored set and **MUST NOT** be delivered.
     - If Decision S2's `provider.list(caller)` fallback throws or rejects, the server **MUST**
       fail closed, report the error to its error hook, and answer JSON-RPC `-32603` (RS3).
     - If the resulting honored set is empty (zero honored URIs), the server **MUST NOT** open or
       hold a stream and **MUST NOT** consume a subscription slot; it **MUST** answer JSON-RPC
       `-32602` immediately.
  4. **Capacity checks** (JSON-RPC `-32603` before acknowledgment): on protected/credentialed HTTP,
     refuse unbindable credentials missing non-empty `issuer`, `subject`, or `clientId` (RS5, M8),
     then check `maxSubscriptionsPerPrincipal`, then check `maxSubscriptions`.
- **Slot accounting:** Each admitted `subscriptions/listen` stream consumes **1 subscription slot**
  (regardless of how many URIs, up to `maxUrisPerSubscription`, it watches).
- **Acknowledgment notification:** Once at least one URI is honored and a capacity slot is
  reserved, the server **MUST** emit `notifications/subscriptions/acknowledged` before delivering
  any update notification on that subscription:
  ```json
  {
    "jsonrpc": "2.0",
    "method": "notifications/subscriptions/acknowledged",
    "params": {
      "notifications": {
        "resourceSubscriptions": ["ui://app/doc/1"]
      },
      "_meta": {
        "io.modelcontextprotocol/subscriptionId": 1
      }
    }
  }
  ```
- **Update notification:** Each delivered change notice has:
  ```json
  {
    "jsonrpc": "2.0",
    "method": "notifications/resources/updated",
    "params": {
      "uri": "ui://app/doc/1",
      "_meta": {
        "io.modelcontextprotocol/subscriptionId": 1
      }
    }
  }
  ```
- **Graceful completion:** When the server ends an open `subscriptions/listen` stream gracefully
  (lifetime expiry, token expiry, revocation while the transport is writable, or orderly server
  shutdown), it **MUST** send a JSON-RPC result matching `SubscriptionsListenResult`:
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "result": {
      "resultType": "complete",
      "_meta": {
        "io.modelcontextprotocol/subscriptionId": 1,
        "io.modelcontextprotocol/serverInfo": {
          "name": "<server-name>",
          "version": "<server-version>"
        }
      }
    }
  }
  ```
- **Client teardown and disconnect:** On HTTP, aborting or closing the HTTP stream ends the
  subscription and releases its slot immediately. On stdio, `notifications/cancelled` referencing the
  `subscriptions/listen` request `id`, or closing the stdio connection, ends the subscription and
  releases all slots held by that connection immediately.

### Legacy `2025-11-25` stdio (`resources/subscribe` / `resources/unsubscribe`)

- **Slot accounting:** On legacy `2025-11-25` stdio, each distinct subscribed URI on a connection
  consumes **1 subscription slot** toward `maxSubscriptions`.
- **`resources/subscribe`** takes `params: { uri: string, _meta?: Record<string, unknown> }` and
  evaluates in this order:
  1. Validate `params.uri` (must be a string passing R2 syntax) and any declared context fields in
     `params._meta` (RS3). If `uri` is missing or not a string, or declared context fields fail
     validation, answer JSON-RPC `-32602` (including `data: { "uri": <requested URI> }` when `uri`
     is a string).
  2. Refuse any `skill://` URI (ASCII case-insensitive scheme comparison, RFC 3986 §3.1) and any
     URI refused by RS3 per-URI admission (`canSubscribe`) with JSON-RPC `-32602` and
     `data: { "uri": <requested URI> }` (matching R4's indistinguishable-from-absent rule).
  3. If this stdio connection is already subscribed to `uri`, answer `{}` idempotently **before**
     checking `maxSubscriptions` (consuming no additional slot).
  4. Otherwise enforce `maxSubscriptions` (answering JSON-RPC `-32603` when full), record the
     subscription on that connection, and answer `{}`.
- **`resources/unsubscribe`** takes `params: { uri: string }`. If `uri` is missing or not a string,
  answer `-32602`. Otherwise remove `uri` from that connection's active set (a no-op if not
  subscribed), release its slot if present, and answer `{}`.
- **Delivery:** While `uri` is subscribed on that connection, matching updates emit
  `notifications/resources/updated` with `params: { "uri": "<uri>" }`. After unsubscribe or
  connection close, no further notifications are delivered and all slots held by that connection
  are released.

## RS3. Authorization, declared context fields, and per-URI admission

- **Protected HTTP (`authorization` profile, M1 and M6):**
  - On HTTP with authorization configured — or on a host-admitted credentialed HTTP lane —
    `subscriptions/listen` **MUST** run bearer token verification (M2/M3), `requiredScopes` /
    `ScopeView` scope enforcement (M6), and any configured host authorizer hook (`authorize`, below)
    **before** validating URIs, opening an SSE stream, or reserving any subscription slot.
  - Missing, invalid, expired, or insufficiently scoped credentials **MUST** fail closed with the
    HTTP 401 / 403 or authorization refusal required by [`authorization.md`](./authorization.md)
    before any subscription state is created.
- **Host authorizer hook (`authorize`):**
  - Every claiming implementation that serves HTTP **MUST** accept an optional host authorizer hook
    (`authorize(credentials) -> allow | refuse`, sync or async, where `credentials` is the
    verified [M4](./authorization.md#m4-credentials) `Credentials` object).
  - When configured on protected HTTP, the hook runs once at `subscriptions/listen` admission
    (a refusal rejects the request before any stream opens, matching HTTP 403 / authorization
    refusal) and again before delivering each matching update on an open stream (RS5).
  - If the hook throws, rejects, or returns a malformed verdict, the server **MUST** fail closed
    (refuse admission or suppress delivery and terminate the stream) and report the error to the
    server's error hook without leaking internal details to the caller.
- **Trusted stdio (M1 exemption):**
  - Per [`authorization.md`](./authorization.md#m1-where-it-applies) M1, stdio is exempt from HTTP
    bearer token verification and the HTTP host authorizer hook.
  - Stdio **MUST** still validate declared context fields, reject `skill://` and syntactically
    invalid URIs, enforce capacity and URI-count bounds, and run `canSubscribe(uri, caller)` when
    the provider supplies one.
- **Declared context fields and `actor` (`context-fields.md`):**
  - On `subscriptions/listen` (HTTP and stdio) and legacy stdio `resources/subscribe`, the server
    **MUST** read and validate any server-declared context fields from `params._meta` under the
    rules of [`context-fields.md`](./context-fields.md), populating
    `ResourceSubscriptionCaller.contextFields`.
  - Unlike `resources/read` (R4), when a host configures a request context hook (`createContext` /
    `context_hook`) that supplies trusted context fields or `actor`, the server runs it at
    subscription admission so trusted host-supplied context values **MUST** win over `_meta`.
    Undeclared `_meta` keys **MUST** be ignored for `contextFields`. When authenticated HTTP has no
    explicit actor mapping, `actor` follows [M4](./authorization.md#m4-credentials)'s default
    mapping (or is omitted when unavailable).
  - A value that fails its declared schema, or an absent/`null` value for a `required` context
    field, **MUST** fail the subscription request with JSON-RPC `-32602` (naming the field and its
    `_meta` key) before opening a stream or recording a subscription.
  - On protected HTTP, `canSubscribe` **MUST** verify that `caller.credentials` authorize any
    claimed value in `caller.contextFields` rather than trusting `_meta` alone.
- **Per-URI admission (Decision S2):**
  - `skill://` URIs (ASCII case-insensitive scheme comparison, RFC 3986 §3.1) are **NEVER**
    subscribable.
  - When `canSubscribe(uri, caller)` is supplied, it decides whether `caller` may subscribe to
    `uri`. If `canSubscribe` throws or rejects, the server **MUST** fail closed (treat the URI as
    refused, never admitted) and report the error to the server's error hook without leaking internal
    details to the caller.
  - When `canSubscribe` is omitted:
    - On HTTP whenever authorization is configured **or** the request carries verified credentials
      (`authConfigured === true || caller.credentials !== undefined`), the server **MUST** fail
      closed and admit `uri` **only** if `uri` appears in `provider.list(caller)` (exact string
      match). Unlisted template URIs are refused until `canSubscribe` explicitly authorizes them.
      If `provider.list(caller)` throws or rejects during this check, the server **MUST** fail
      closed (refusing every URI it would have decided), report the error to its error hook, and
      answer JSON-RPC `-32603` (matching R2's `-32603` for a provider list that fails).
    - On unauthenticated HTTP (no authorization configured and no verified credentials) or on
      stdio without `canSubscribe`, any syntactically valid non-`skill://` URI is admitted.

## RS4. Publication, per-caller privacy, and audience filtering

- **Fail-fast publication (`notifyResourceUpdated`):**
  - Calling `notifyResourceUpdated(uri, options?)` **MUST** validate `uri` synchronously against R2
    (non-empty absolute URI with a scheme and no whitespace or control characters) and **MUST**
    reject any `skill://` URI — comparing the URI scheme **ASCII case-insensitively** (RFC 3986
    §3.1; rejecting `skill://`, `SKILL://`, and mixed case) while keeping URI matching exact — by
    throwing or returning an error synchronously.
  - For a valid non-`skill://` URI with no matching active subscriber, `notifyResourceUpdated`
    **MUST** be a safe no-op.
- **No payload data on the wire:** `notifications/resources/updated` **MUST** carry only `{ uri }`
  (plus `_meta["io.modelcontextprotocol/subscriptionId"]` on `2026-07-28`). Resource contents,
  diffs, command names, actor labels, and audience descriptors **MUST NEVER** appear in the wire
  notification.
- **Per-caller privacy (`options.audience`):**
  - When a URI's content varies per caller (`ResourceCaller`), URI-only publication would disclose
    one authorized reader's activity to another authorized reader of the same URI. Publishers
    **MUST** restrict URI-only `notifyResourceUpdated(uri)` calls to changes shared by all
    authorized readers of `uri`, or pass `options.audience` so the server delivers only to matching
    subscribers.
  - **`ResourceUpdateAudienceDescriptor`** is a serializable object
    `{ principals?: ResourceAudiencePrincipal[], scopes?: string[] }`, where each
    `ResourceAudiencePrincipal` is `{ issuer: string, subject?: string, clientId?: string }`:
    - **Fail-closed validation:** Passing an invalid descriptor **MUST** fail synchronously (throw
      or return an error) and emit nothing. A descriptor is invalid when:
      - it is not a plain JSON object (e.g. `null`, primitive, array), or neither `principals` nor
        `scopes` is present (an empty `{}` fails closed);
      - it contains any unrecognized own key outside `principals` and `scopes` (prevents silent
        fail-open widening from typos such as `scope`);
      - `principals` is present and is not a non-empty array, or any element is not a plain object,
        or contains any unrecognized own key outside `issuer`, `subject`, and `clientId` (prevents
        typos such as `client_id`), or lacks a non-empty `issuer` string, or lacks both a non-empty
        `subject` string and a non-empty `clientId` string (RFC 7519 §4.1.2: `sub` and `clientId`
        are scoped to their `iss`);
      - any present `issuer`, `subject`, or `clientId` is not a non-empty string;
      - `scopes` is present and is not a non-empty array of valid scope tokens under
        [`authorization.md`](./authorization.md#m32-the-scope-claim) M3.2 (non-empty strings of
        `%x21 / %x23-5B / %x5D-7E`, no whitespace or control characters).
    - **Matching semantics:**
      - A subscriber without verified `credentials` **NEVER** matches a
        `ResourceUpdateAudienceDescriptor`.
      - A `ResourceAudiencePrincipal` entry matches `credentials` if and only if
        `entry.issuer === credentials.issuer`, and (when `entry.subject` is set)
        `entry.subject === credentials.subject`, and (when `entry.clientId` is set)
        `entry.clientId === credentials.clientId`.
      - `principals` matches if and only if at least one entry in `principals` matches (logical OR
        across entries).
      - `scopes` matches if and only if `credentials.scopes` contains every scope in `scopes`
        (exact string match, logical AND across listed scopes).
      - When both `principals` and `scopes` are present, both **MUST** match (logical AND).
  - **Function predicates and multi-process buses:**
    - A function predicate `(caller: ResourceSubscriptionCaller) => boolean` is permitted **only**
      with the default in-process event bus. If a custom/multi-process event bus is configured,
      supplying a function predicate **MUST** fail closed synchronously (throw or return an error)
      and publish nothing.
    - If a function predicate throws during evaluation for a subscriber, the server **MUST** fail
      closed for that subscriber (suppress delivery) and report the error to its error hook.
    - Multi-process event bus adapters carry `{ uri, audience?: ResourceUpdateAudienceDescriptor }`
      internally and **MUST** strip `audience` before emitting `notifications/resources/updated` on
      the wire.

## RS5. Revocation, bounded stream lifetime, and backpressure

- **Revocation while a token remains unexpired:**
  - On protected HTTP, admission-time checks plus token expiry alone allow a removed member or
    disconnected agent to keep receiving notices while their JWT remains valid.
  - Every claiming implementation that serves HTTP **MUST** provide both revocation mechanisms so a
    host can suppress post-revocation delivery before JWT expiry:
    1. **Authorizer re-check:** Whenever a host authorizer hook (`authorize`, RS3) is configured on
       protected HTTP, the server **MUST** re-check `authorize(credentials)` before delivering a
       matching update on an open stream. If the hook refuses, throws, rejects, or returns a
       malformed verdict, the server **MUST NOT** emit the update, **MUST** terminate the stream
       (graceful `SubscriptionsListenResult` when writable, otherwise closing the stream), **MUST**
       release its capacity slot immediately, and (on error/malformed verdict) **MUST** report to
       its error hook.
    2. **Explicit invalidation (`revokeResourceSubscriptions(selector)`):** Every claiming HTTP
       server **MUST** expose an explicit revocation operation taking a `ResourceAudienceSelector`
       under the exact same validation and custom-bus fail-closed rules as RS4 `audience`. Calling
       it **MUST** immediately terminate every matching open HTTP stream (graceful
       `SubscriptionsListenResult` when writable, otherwise closing the stream) without delivering
       further updates and **MUST** release their capacity slots immediately.
- **Bounded HTTP stream lifetime and epoch-second expiry math:**
  - `credentials.expiresAt` is in **epoch seconds** ([M4](./authorization.md#m4-credentials)),
    while `maxStreamLifetimeMs` is in **milliseconds**.
  - For an HTTP `subscriptions/listen` stream admitted at `nowMs` (epoch milliseconds), the
    effective maximum lifetime in milliseconds **MUST** be:
    - when `credentials.expiresAt` is present:
      `min(maxStreamLifetimeMs, max(0, credentials.expiresAt * 1000 - nowMs))`;
    - otherwise: `maxStreamLifetimeMs`.
  - When `credentials.expiresAt` is present and `credentials.expiresAt * 1000 <= nowMs` at
    admission (even if the token fell inside M3's clock-skew grace window), the server **MUST NOT**
    open or hold a stream or consume a slot: it **MUST** refuse the request with HTTP 401
    (`error="invalid_token"`, [M5](./authorization.md#m5-401-and-403)) on bearer-authenticated
    HTTP (or JSON-RPC `-32602` on a non-bearer host-admitted lane without an HTTP 401 challenge).
  - When the effective lifetime elapses on an open HTTP stream, the server **MUST** close the
    stream gracefully with `SubscriptionsListenResult` (`resultType: "complete"`) and release its
    slot.
- **Capacity limits and slow-reader backpressure:**
  - **`maxSubscriptions`** (default `256`): when the server is at capacity (counted in RS2 slots), a
    new subscription request **MUST** be refused before acknowledgment with JSON-RPC `-32603`
    without evicting any active subscription.
  - **`maxSubscriptionsPerPrincipal`** (default `16`, protected/credentialed HTTP): keyed strictly
    by the exact verified credential tuple `(credentials.issuer, credentials.subject,
    credentials.clientId)` (independent of host actor mapping). If verified credentials on a
    protected/credentialed HTTP subscription request lack a non-empty `issuer`, `subject`, or
    `clientId` (matching M8's unbindable-credentials guard), the server **MUST** refuse the request
    before acknowledgment with JSON-RPC `-32603` whose message names no one. When a principal is at
    its cap, a new subscription request from that principal **MUST** be refused before
    acknowledgment with JSON-RPC `-32603`.
  - **`maxUrisPerSubscription`** (default `64`): checked on the raw requested URI array before
    deduplication; exceeding it answers JSON-RPC `-32602` before opening a stream (RS2).
  - **`maxPendingEvents`** (default `64`, and/or a bounded byte budget): each open stream **MUST**
    bound its queued undelivered notifications. If a slow reader's pending queue would exceed
    `maxPendingEvents`, the server **MUST** drop the overflowing event, abort/close that slow
    reader's stream immediately (no graceful `SubscriptionsListenResult` is required because the
    transport is already backpressured), and release its capacity slot rather than buffering
    unboundedly.

## RS6. Conformance and implementation status

[`vectors/resource-subscriptions.json`](./vectors/resource-subscriptions.json) holds the
specification-authored vectors for rules RS1 to RS5. Each language that claims the
`resource-subscriptions` profile loads and executes every section that applies to its transports
(C++'s stdio-only `afd::mcp_stdio` runs `"transport": "any"` and `"transport": "stdio"` cases plus
config, URI validation, and audience-descriptor cases, and skips `"transport": "http"` cases):

- **`shared`**: shared `contextField` (`dev.loam/scope`) and `canSubscribeRules` definitions used
  by both `listenRequests` and `legacyStdioSubscribe`:
  - `prefix:<p>` — admits `uri` iff `uri` starts with `<p>` (exact string prefix);
  - `matches-scope-projectId` — reads `caller.contextFields.scope.projectId` and admits `uri` iff
    `projectId` is a non-empty string and `uri` starts with `"doc://" + projectId + "/"`.
- **`capabilityAdvertisement`** (RS1, RS2): combinations of resource provider, skill catalog,
  subscription opt-in, MCP era, and transport → expected `resources` capability (omitted when
  language-dependent on deprecated SSE), `subscribe`, `listChanged` (`false`), and whether
  `resource-subscriptions` `1.0` is advertised in `_meta["dev.afd/contract"].profiles`.
- **`configValidation`** (RS1, RS5): valid defaults and custom bounds vs invalid non-positive or
  non-integer bounds that must fail construction.
- **`notifyUriValidation`** (RS4): URIs passed to `notifyResourceUpdated(uri)` that must succeed
  (valid non-`skill://` R2 URIs) or fail synchronously (empty, missing scheme, whitespace, control
  characters, `skill://` and `SKILL://`).
- **`listenRequests`** (RS2, RS3, RS5): modern `2026-07-28` `subscriptions/listen` admission cases
  with explicit `setup.caseDefaults` and `"transport": "any" | "http" | "stdio"` — absent,
  non-array, non-string, empty, oversized, and malformed URI lists; lowercase and uppercase
  `skill://` filtering; mixed partial acknowledgment with deduplication; zero-honored `-32602`
  refusal without consuming a slot; Decision S2 fail-closed `provider.list(caller)` fallback on
  protected/credentialed HTTP vs unauthenticated HTTP and stdio; declared context-field validation
  and `canSubscribe` delivery; and `maxSubscriptions` / `maxSubscriptionsPerPrincipal` `-32603`
  refusals.
- **`legacyStdioSubscribe`** (RS2, RS3): legacy `2025-11-25` stdio `resources/subscribe` and
  `resources/unsubscribe` — valid subscribe, lowercase and uppercase `skill://` and malformed URI
  `-32602` with `data.uri`, `canSubscribe` cross-project refusal via `caller.contextFields`,
  invalid declared context field `-32602`, idempotent `resources/unsubscribe`, and `-32601` when
  disabled or on legacy HTTP.
- **`audienceDescriptors`** (RS4): `validation` (valid descriptors and fail-closed invalid shapes
  including non-object, empty `{}`, unrecognized keys, missing/non-string `issuer`, missing both
  `subject` and `clientId`, and malformed scopes) and `matching` (issuer-bound principal matching,
  OR across `principals`, AND across `scopes` and between `principals` and `scopes`, and
  non-matching unauthenticated callers).
- **`streamExpiry`** (RS5): exact epoch-second-to-millisecond lifetime calculation cases including
  sub-second `nowMs`, token-expiry shorter than `maxStreamLifetimeMs`, token-expiry longer than
  `maxStreamLifetimeMs`, exact boundary `expiresAt * 1000 === nowMs`, and already-expired tokens
  within M3's clock-skew window.

Behavioral scenarios that depend on live streams — `_meta["io.modelcontextprotocol/subscriptionId"]`
echoing the request `id` verbatim, two authorized readers of the same URI with `audience`
isolation, fail-closed function predicate on a custom multi-process bus, revocation between
acknowledgment and update (both authorizer re-check and `revokeResourceSubscriptions`), graceful
`SubscriptionsListenResult` on expiry, and slow-reader `maxPendingEvents` overflow — are required
in each claiming language's transport test suite alongside the vector loader.

<!-- generated:capabilities:spec.resource-subscriptions.status:start -->
| Rule | TypeScript | Python | Rust | C++ |
| --- | --- | --- | --- | --- |
| Resource subscriptions (RS1 to RS5) and [`vectors/resource-subscriptions.json`](./vectors/resource-subscriptions.json) | Yes (`resourceSubscriptions` / `resources.subscriptions` opt-in; AFD-owned `subscriptions/listen` on `/mcp` and modern stdio, stateful `resources/subscribe`/`unsubscribe` on legacy stdio, `notifyResourceUpdated` and `revokeResourceSubscriptions`; loads `spec/vectors/resource-subscriptions.json`, #4861) | Yes (`resource_subscriptions` / `ResourceProvider.subscriptions` opt-in; AFD-owned `subscriptions/listen` on `/mcp` and modern stdio, stateful `resources/subscribe`/`unsubscribe` on legacy stdio, `notify_resource_updated`, `revoke_resource_subscriptions` and `authorize`; opt-out servers answer `-32602` instead of echoing URIs; loads `spec/vectors/resource-subscriptions.json`, #5051) | Yes (`McpServer::with_resource_subscriptions`, HTTP SSE and dual-era stdio via `serve_stdio`/`serve_io`, #5052) | Yes (`StdioServerOptions::resource_subscriptions` opt-in on `afd::mcp_stdio`: modern `subscriptions/listen` + `notifications/cancelled`, legacy stateful stdio `resources/subscribe`/`unsubscribe`, `notify_resource_updated`, `close_subscriptions`, declared context fields, audience descriptors and `max_pending_events` overflow; stdio-only per RS6; loads `spec/vectors/resource-subscriptions.json`, #5053) |
<!-- generated:capabilities:spec.resource-subscriptions.status:end -->
