---
"afd-python": patch
---

### Security

- **The executor runs a dispatch of a command declaring `secret` off every recording parent's tape** (#2891), as Rust's registry does, with or without `create_journal_middleware` in the server's own chain. A recording caller that runs a secret command on a server with no journal (`server.execute("token-mint", {}, context)`) no longer gets the secret's random values on its tape; its tape is marked `truncated`. Botcore's `create_host_mcp_server` inherits the fix. A recording tape also refuses a read taken inside a secret call nested below its own, whatever source it came through (a host's own source wrapping a recording one), as Rust's secret scope does (`afd.core.secret_scope`); each continuation the engine builds takes its dispatch's scope again, so a middleware that moves the chain to a thread keeps it.
- **An off-tape step leaves the tape of a recorder of the same secret call alone.** Two redacting journals in one chain on a secret call now both keep the call's reads, instead of the inner one marking the outer entry `truncated`.
- **Work a recorded parent started before a nested secret call reads off tape while that call runs.** A worker or queue the parent started, serving the secret call, no longer puts the secret's values on the parent's tape: the read takes the off-tape source and the parent's tape is marked `truncated`, as TypeScript's journal does.
