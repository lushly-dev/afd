---
"@lushly-dev/afd-server": patch
---

A task on a `TaskStore` whose `update` returns nothing now fails with JSON-RPC `-32603` before its handler runs when the record read back after `handler-started` lacks `handlerStarted: true` or the read throws, as Python and Rust do. Before, a store that dropped the change still ran the handler without the cancel-versus-start barrier, and a failed read left the task `working` until its TTL (#3977).
