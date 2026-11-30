---
"afd-rust": patch
---

### Security

- **The MCP server's trace IDs are opaque**: `<prefix>-` and 128 random bits as 32 hex digits, with no clock and no per-process call counter. A trace ID that reached another caller (an event they read) told them how many calls the process served between two of its own (#3297). Batch items keep `<batch trace>-<index>`.
