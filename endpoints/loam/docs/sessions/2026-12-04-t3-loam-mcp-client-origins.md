# Phase 6 follow-up #4182: browser MCP clients on listed origins

What the owner decided in [#3825](https://github.com/lushly-dev/afd/issues/3825), built in
[phase 6's 3.6](../phases/6-hosts/spec.md#36-mounting-afds-handler)
([#4182](https://github.com/lushly-dev/afd/issues/4182)):

- `loam.server.toml` takes `[mcp] client_origins`, up to 16 origins, each `https:`, or `http:` on a loopback host.
  The server's own origin and the sandbox's are refused, since the sandbox runs views.
- A listed origin gets the CORS preflight and CORS headers on `<base>mcp`, on RFC 9728's two metadata URLs and on the
  authorization server's metadata at the root. Its origin is echoed, never `*`, and no
  `Access-Control-Allow-Credentials` is sent. AFD's handler already did this once given `cors: true`, so the host only
  routes `OPTIONS` to it, and adds the same headers to the one document it answers itself.
- An unlisted origin is refused with 403 and no CORS, as before. A deployment that lists none is unchanged: no CORS,
  and `OPTIONS` answers 404.

One thing the decision leaves out: Better Auth's own routes, the token endpoint and client registration among them, send
no CORS. A browser client on a listed origin can find the server and call `<base>mcp` with a token it already holds, but
cannot fetch a token itself. Phase 6's follow-ups record this for the owner.
AFD's CORS also leaves out `DELETE` and `Last-Event-ID`, so such a client cannot end its session or resume a stream;
3.6 says so.

Two independent reviews (GPT-6.2 Astra and Claude Opus 5.5) found the root metadata's preflight without 3.5's headers,
preflight tests that asked for less than a browser does, no `Vary: Origin` on an answer with no `Origin`, the `http:`
form of the server's own host and port passing the check, and wording; all fixed.

Verified 2026-12-04 on Linux: the manifest's units (1,445) and the host's (603, with the new `client-origins.test.ts`
on the development profile, over TLS, with a real token).
