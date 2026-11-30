---
"lushly-botcore": minor
---

### Added

- Serve stateless Streamable HTTP MCP at `/<route>/mcp` in `botcore.host_http.create_host_http_app` behind the same per-caller bearer token and route policy as `/<route>/call`, exposing only that route's admitted commands as individual tools alongside AFD's meta-tools and binding every tool call to the verified token's actor via a fail-closed AFD context hook (`mcp=False` disables MCP routes when needed).
- Add the stdlib-only stdio MCP proxy (`botcore.host_mcp_proxy.StdioMcpProxy`, `UnconfiguredMcpServer`, `check_mcp_route`) with modern `server/discover` and legacy `initialize` support, concurrent request dispatch, bounded upstream reads, and `mcp` / `mcp --check` subcommands on `create_remote_cli` (#3466).
