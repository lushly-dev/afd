# Server Card

Profile: `server-card`. This page belongs to the `server-card` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. A server claims it when it is configured to serve an MCP Server Card over HTTP
(SEP-2127, `ext-server-card`).

The `server-card` profile layers on top of the [`http`](./http.md) profile: stdio-only
implementations (such as C++'s `afd::mcp_stdio`) do not claim it. It defines what a server adds
when a host explicitly enables pre-connection HTTP discovery via an MCP Server Card.

Every rule here is normative. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119.

## SC1. Opt-in and route

- Serving a Server Card **MUST** be **off by default**. A server that has not been configured with
  a Server Card **MUST NOT** serve a card and **MUST NOT** send CORS headers on the card path.
- When configured, the card **MUST** be served at `<mcp-path>/server-card`, where `<mcp-path>` is
  the path component of the card's Streamable HTTP remote URL with any trailing `/` removed (for
  example, `https://example.com/mcp` yields `/mcp/server-card`; `https://example.com/` yields
  `/server-card`).
- When a server is mounted under a prefix-stripping router (for example `nest_service("/mcp", ...)`),
  the HTTP service **MAY** explicitly opt into matching `/server-card` beside `<mcp-path>/server-card`.
  A directly mounted service **MUST NOT** serve `/server-card` when `<mcp-path>` is non-empty.

## SC2. Document shape and validation

A Server Card document **MUST** conform to the vendored SEP-2127 JSON Schema
[`schema/server-card.schema.json`](./schema/server-card.schema.json) (vendored from
`ext-server-card` commit `28db12c9`, SHA-256
`8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128`):

- `$schema`: **MUST** equal
  `"https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"`.
- `name`: reverse-DNS identifier matching `^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$` (length 3 to 200
  Unicode scalar values).
- `version`: string of at most 255 Unicode scalar values. A host **MAY** set `version` to the
  server's `serverInfo.version`, or to `""` when it chooses not to disclose a version. Version
  range strings (`^`, `~`, `>`, `<`, `=`, `*`, or `.x` / `.X` wildcards) **MUST** be rejected at
  configuration time.
- `description`: non-empty human-readable description, length 1 to 100 Unicode scalar values.
- `title` (optional): non-empty display title, length 1 to 100 Unicode scalar values; omitted when
  unset.
- `repository` (optional): `{ source, url, id?, subfolder? }`, where `source` is non-empty and
  `url` is an RFC 3986 absolute lowercase `http://` or `https://` URI with valid percent-encoding
  and no single-quote (`'`) characters; optional `id` and `subfolder` are non-empty strings when
  set and omitted when unset.
- `websiteUrl` (optional): RFC 3986 absolute lowercase `http://` or `https://` URI with valid
  percent-encoding and no single-quote (`'`) characters; omitted when unset.
- `remotes`: one or more remote endpoint descriptors. For an AFD Streamable HTTP server, the
  entry is:
  ```json
  {
    "type": "streamable-http",
    "url": "<public MCP URL>",
    "supportedProtocolVersions": ["2026-07-28", "2025-11-25"]
  }
  ```
  where `url` is an RFC 3986 absolute lowercase `http://` or `https://` URL with valid
  percent-encoding and no user information, whitespace, query, fragment, or single-quote (`'`)
  characters (an AFD profile restriction beyond SEP-2127's `Remote.url` regex), and
  `supportedProtocolVersions` is a non-empty list of unique protocol version strings that the
  server actually negotiates.
- **No private disclosure.** A Server Card **MUST NOT** enumerate tools, resources, prompts,
  commands, workspaces, spaces, plugins, members, people, or credentials.
- **Fail at construction.** Invalid card configuration **MUST** fail server or card construction
  before serving; a server **MUST NOT** emit a schema-invalid card.

## SC3. Methods and media type

On `<mcp-path>/server-card`:

- `GET` **MUST** answer HTTP `200 OK` (unless conditional `304`, SC5) with:
  - `Content-Type: application/mcp-server-card+json`
  - `Content-Length` equal to the exact UTF-8 byte length of the serialized JSON document
  - `X-Content-Type-Options: nosniff`
  - the caching and CORS headers of SC4 and SC5.
- `HEAD` **MUST** answer HTTP `200 OK` (unless `304`, SC5) with the exact same headers as `GET`
  (including `Content-Length` and `ETag`) and an empty body.
- `OPTIONS` **MUST** answer HTTP `204 No Content` with the CORS headers of SC4,
  `Cache-Control: public, max-age=3600`, `X-Content-Type-Options: nosniff`, and an empty body.
- Any other HTTP method (`POST`, `PUT`, `DELETE`, `PATCH`, etc.) **MUST** answer HTTP `405 Method
  Not Allowed` with `Allow: GET, HEAD, OPTIONS`, `Cache-Control: no-store`, and **MUST NOT**
  include `Access-Control-Allow-Origin` or other CORS headers.

## SC4. CORS headers

On `GET` (`200` and `304`), `HEAD` (`200` and `304`), and `OPTIONS` (`204`) responses from the
Server Card route, the server **MUST** send:

- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`
- `Access-Control-Allow-Headers: Content-Type, If-None-Match`
- `Access-Control-Expose-Headers: ETag`

Enabling a Server Card **MUST NOT** add `Access-Control-Allow-Origin` to the MCP endpoint itself
or to any other route. Browser `Origin` allowlist checks ([`http.md`, H4](./http.md#h4-host-and-origin-checks))
**MUST NOT** reject requests to the Server Card route, because the card is intentionally readable
cross-origin.

## SC5. Caching and conditional requests

- Every `200`, `304`, and `204` response from the Server Card route **MUST** include
  `Cache-Control: public, max-age=3600`.
- Every `200` and `304` response **MUST** include a strong `ETag` computed deterministically from
  the exact UTF-8 body bytes: `"<first 32 lowercase hex characters of SHA-256(body)>"` (128 bits
  in double quotes).
- On `GET` and `HEAD`, the server **MUST** evaluate all `If-None-Match` request header values
  using RFC 9110 §13.1.2 weak comparison:
  - `*` matches any ETag.
  - Otherwise, split comma-separated entity-tags, strip an optional leading `W/` prefix from each
    quoted entity-tag, and compare case-sensitively with the current strong `ETag`.
  - When matched, answer HTTP `304 Not Modified` with `ETag`, `Cache-Control: public, max-age=3600`,
    `X-Content-Type-Options: nosniff`, the CORS headers of SC4, and an empty body.

## SC6. Host validation and authorization

- **Host validation and body cap.** `Host` header validation ([`http.md`, H4](./http.md#h4-host-and-origin-checks))
  and the configured request body cap ([`http.md`, H5](./http.md#h5-request-body-cap)) **MUST** run
  before serving the Server Card. On HTTP/1.1, a missing `Host` header (even in absolute form), a
  malformed `Host` (including userinfo or a non-numeric port), repeated `Host` headers, or a
  mismatch between `Host` and the request-target authority **MUST** be answered with HTTP `400`;
  a disallowed `Host` **MUST** be answered with HTTP `403` (or `421`); and a request body exceeding
  the cap **MUST** be answered with HTTP `413` — in all cases with **no** CORS headers and no card
  bytes.
- **Authorization.** When the [`authorization`](./authorization.md) profile is also active on the
  server, the Server Card route (`GET`, `HEAD`, `OPTIONS`) **MUST** answer without requiring a
  bearer token (alongside protected-resource metadata, M7), while still remaining behind `Host`
  validation and any host body or per-IP rate limits.
- **Deployment-mode policy.** A host whose local/unauthenticated or gateway deployment modes
  disallow public discovery **MUST** refuse enabling the Server Card in its own configuration
  layer. The `server-card` profile itself stays opt-in and off by default.

## SC7. Contract advertisement

A server claiming the `server-card` profile that is serving a configured Server Card over HTTP
**MUST** advertise `"server-card": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles`
([`tool-strategies.md#contract-advertisement`](./tool-strategies.md#contract-advertisement)).
When no Server Card is configured, or on non-HTTP transports such as stdio, `"server-card"`
**MUST NOT** be advertised.

## Conformance

[`server-card.json`](./vectors/server-card.json) holds the specification-authored vectors for
rules SC1 to SC7 (configuration validation, `ETag` / `If-None-Match` matching, and HTTP responses
with and without authorization), and
[`schema/server-card.schema.json`](./schema/server-card.schema.json) is the vendored SEP-2127
schema that emitted cards validate against.

| Language | Status | Suite |
| --- | --- | --- |
| Rust | Implemented (`server` / `server-auth`) | `packages/rust/tests/server_card_vectors.rs` |
| TypeScript | Implemented (`serverCard` option on `createMcpServer` / `createMcpHandler`) | `packages/server/src/server-card-vectors.test.ts` |
| Python | Implemented (`create_server(server_card=...)`, `streamable_http_app`; under uvicorn with httptools an absolute-form target's authority is not visible to compare with `Host`) | `python/tests/test_server_card_vectors.py` |
| C++ | N/A (no HTTP server by design) | — |
