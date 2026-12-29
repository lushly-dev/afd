# HTTP

Profile: `http`. This page belongs to the `http` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. A server claims it when it serves MCP on Streamable HTTP.

The core needs one MCP transport, and stdio is enough: C++'s `afd::mcp_stdio` serves no HTTP by
design. This profile specifies what a server adds when it serves MCP over Streamable HTTP in both
eras ([protocol conformance](./protocol-conformance.md#eras)). The
[`authorization`](./authorization.md) profile is specified on top of it: a server claims
authorization only on HTTP.

Every rule here is normative. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119.

## H1. One endpoint, both eras

One Streamable HTTP endpoint (`/mcp` by default) **MUST** serve both:

- **MCP 2026-07-28 (modern, stateless):** requests accepted without `initialize`, carrying
  `_meta["io.modelcontextprotocol/protocolVersion"]` and
  `_meta["io.modelcontextprotocol/clientCapabilities"]`, with `server/discover` describing the
  server.
- **MCP 2025 (legacy):** sessions opened with `initialize` on the same endpoint.

## H2. Modern-era headers

On MCP 2026-07-28 HTTP `POST` requests:

- Every request carries `MCP-Protocol-Version` and `Mcp-Method`.
- Requests whose method names a target **MUST** also carry `Mcp-Name` matching the target in the
  JSON-RPC body:
  - `tools/call` → `params.name`;
  - `resources/read` → `params.uri` ([resources, R5](./mcp-resources.md#r5-headers-templates-and-subscriptions));
  - `tasks/get`, `tasks/update`, `tasks/cancel` → task id ([tasks](./tasks.md)).
- Requests whose method names no target (`server/discover`, `tools/list`, `resources/list`,
  `resources/templates/list`, `skills/list`, `skills/get`, `resources/directory/read`) carry no
  `Mcp-Name` and **MUST NOT** be rejected for omitting it.
- A header that disagrees with the JSON-RPC body (`Mcp-Method` or `Mcp-Name`), or a missing
  `Mcp-Name` where the method names a target, **MUST** be answered with HTTP `400` and JSON-RPC
  error code `-32020`.
- An unsupported protocol version **MUST** be answered with JSON-RPC error code `-32022` and
  `data.supported` listing the supported versions.

## H3. `GET` on the endpoint

A `GET` request on the Streamable HTTP endpoint **MUST** be answered with HTTP `405` Method Not
Allowed (with `Allow: POST`). No AFD server opens a standalone `GET` SSE stream on `/mcp`.

## H4. Host and Origin checks

Host and Origin checks **MUST** run before authentication and before the MCP SDK handles the
request:

- **Host:** only configured allowed hosts (defaulting to loopback: `localhost`, `127.0.0.1`,
  `[::1]`, matching case-insensitively with optional port) are accepted. A disallowed `Host`
  **MUST** be refused (HTTP `403` or `421`).
- **Origin:** requests without an `Origin` header (non-browser clients) are permitted. When
  `Origin` is present, a foreign origin not in the server's configured `allowedOrigins` (and not
  same-origin where the host permits same-origin) **MUST** be refused with HTTP `403`. `devMode`
  **MUST NOT** disable Host or Origin validation.

*Non-normative note:* Allowlist entry forms differ by implementation rather than being fixed by
this profile: TypeScript (`allowedHosts`) takes host names only (without ports); Rust
(`allowed_hosts`) also takes `host:port`, which matches only that port, while a bare host name
matches any port or none; Python (`allowed_hosts`) also takes `host:port` (matching only that port)
and `host:*` (Python-only)—on `/mcp`, the Python MCP SDK matches bare `host` and `host:port`
literally and requires a port for `host:*`, whereas on `/mcp/server-card` AFD matches bare `host`
and `host:*` with any port or none.

## H5. Request body size cap

An HTTP server **MUST** enforce a configurable request body size cap (default 1 MiB in TypeScript
and Rust; 4 MiB in Python's MCP SDK) and reject any request whose body exceeds the cap with HTTP
`413` Payload Too Large before dispatching any command.

## H6. Server instances

A server states whether it runs as one process or as several behind one URL (`instances`:
`'single'` or `'multiple'`; [#2224](https://github.com/lushly-dev/afd/issues/2224),
[#2242](https://github.com/lushly-dev/afd/issues/2242)):

- **`confirmationKey` length:** whenever a `confirmationKey` is supplied, it **MUST** be at least
  32 bytes (UTF-8 bytes when passed as a string), regardless of whether `instances` is `'single'`,
  `'multiple'`, or omitted. Shorter keys **MUST** fail server construction or validation.
- **`instances: "multiple"`:** construction or startup validation **MUST** fail when any active
  per-process default lacks a shared backing store:
  - confirmations are enabled (`confirmations !== "off"`) or an approval middleware uses
    `relay: "mcp-elicitation"` without a shared `confirmationKey`;
  - an approval middleware using single-use replay (or paired with `HumanRelay`) lacks a shared
    `nonceStore`.
- **`instances: "single"`:** permitted and silences the HTTP process warning.
- **`instances` omitted:** permitted; serving over HTTP **MUST** log one warning per process to
  stderr when a per-process default is active. Stdio **MUST NOT** log that warning.

## Per-request context

A server on HTTP builds each call's context from the request: the actor, and the verified
credentials when the server is configured with [authorization](./authorization.md#m4-credentials).
Over stdio there is no HTTP request to read.

## AFD's own HTTP routes

TypeScript also serves AFD's own routes beside MCP: `/rpc`, `/batch` and `/stream`
([streaming](./streaming.md#surfaces)), and the deprecated MCP 2024-11-05 `/sse` and `/message`
lane. They run the same exposure, confirmation, approval, scope and validation checks as MCP.
The routes take the active context from the request's MCP session, or without one from
`_meta["dev.afd/context"]` for that request only ([contexts](./contexts.md#the-active-context)).

## Error codes

The HTTP layer's codes are transport codes, outside the shared catalog
([error codes, HTTP layer](./error-codes.md#http-layer)): `METHOD_NOT_ALLOWED`,
`SSE_CAPACITY_REACHED` and `HTTP_<status>`. A client on HTTP reads its own
([MCP client](./error-codes.md#mcp-client)).

## Conformance

[`http.json`](./vectors/http.json) holds the specification-authored vectors for rules H1 to H6 (headers,
`GET` → 405, Host/Origin checks, body size cap, and `instances`). Each language that claims the
`http` profile loads and runs it:

| Language | Suite |
| --- | --- |
| TypeScript | `packages/server/src/http-vectors.test.ts` |
| Python | `python/tests/test_http_vectors.py` |
| Rust | `packages/rust/tests/http_vectors.rs` |
| C++ | N/A (no HTTP server by design) |
