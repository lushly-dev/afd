---
"@lushly-dev/afd-client": patch
---

Disconnected HTTP command streams now report cancellation once even when completion is already buffered. Closing an authenticated SSE connection inside a callback stops delivery of remaining buffered messages.
