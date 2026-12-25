---
"lushly-botcore": patch
---

### Fixed

- **The GitHub connector retries a server error after seconds, not up to an hour** (lushly-dev/afd#5748). GitHub sends its rate-limit headers with 5xx answers too, and the connector waited for the reset time in them even with requests left. It now waits for the reset only after a 429 or when no requests remain.
