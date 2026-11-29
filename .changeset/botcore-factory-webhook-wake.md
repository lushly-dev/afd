---
"lushly-botcore": minor
---

### Added

- **botcore-factory wakes the foreman through a T3 Code webhook.** With the new `foreman.webhook` dial on (off by default), the lane posts each open event after every step to the webhook in `webhook.json`, which lives in the lane's state directory and never in the repository. Each post has a compact, HMAC-SHA256-signed body (`X-Factory-Signature: sha256=<hex>`) and starts a fresh foreman session. A failed post is tried again with backoff while the event is open, and nothing the webhook does pauses, blocks or ejects anything. `lane-status` reports the delivery as `webhook`, never with its URL or secret. `lane-wait` stays the fallback (#3277).
