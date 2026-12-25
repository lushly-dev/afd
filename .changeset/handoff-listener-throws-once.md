---
"@lushly-dev/afd-client": patch
---

Deliver a handoff message once when `onMessage` throws. The built-in WebSocket and `EventSource` handlers called `onMessage` again with the raw text and could lose the first error. The error now leaves the handler uncaught and does not reach `onError`. A browser reports it and the connection stays open. Node.js ends the process by default, so catch errors inside `onMessage` ([#5704](https://github.com/lushly-dev/afd/issues/5704)).
