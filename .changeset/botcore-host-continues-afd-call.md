---
"lushly-botcore": patch
---

### Fixed

- **A redacting journal on `create_host_mcp_server` and one in the host's own chain both keep a secret call's reads** (afd#3095). The AFD adapter runs `host.execute` inside `afd.core.continued_dispatch()`, so the host's dispatch counts as the AFD call it serves and the host's off-tape step no longer marks AFD's entry for that call `truncated`. A call the served command runs in turn on `current_call()` is still nested and stays off both tapes. On an `afd` without `continued_dispatch` the adapter behaves as before.
