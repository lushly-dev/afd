---
"lushly-botcore": patch
---

### Fixed

- The factory gateway now retries briefly when a Windows reader blocks replacement of `ack.json`. A short read by the admin command no longer costs a maintenance acknowledgment.
