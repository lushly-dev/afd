---
"lushly-botcore": patch
---

### Fixed

- **A failed maintenance write leaves no partial file** ([#5433](https://github.com/lushly-dev/afd/issues/5433)). When the gateway cannot finish writing `maintenance/ack.json`, or `factory-gateway-admin maintenance hold` its hold, on a full disk for example, it removes the unfinished `.partial` file and leaves the acknowledgment or hold already in place unchanged.
