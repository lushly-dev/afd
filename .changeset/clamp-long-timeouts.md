---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-client": patch
---

Clamp `setTimeout` delays to `2,147,483,647` ms (~24.8 days) across batch, atomic batch, pipeline, stream, `createTimeoutController`, `exec`, and `McpClient.connect()`, so finite timeouts above 24.8 days count as the maximum timer delay instead of overflowing and expiring after 1 ms (#6070).
