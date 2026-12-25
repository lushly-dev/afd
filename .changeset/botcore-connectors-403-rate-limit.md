---
"lushly-botcore": patch
---

### Fixed

- **The GitHub connector reports a rate limit answered with 403 as a rate limit** ([#5750](https://github.com/lushly-dev/afd/issues/5750)). GitHub may answer 403 when no requests remain, and the connector called that `FORBIDDEN` and suggested checking permissions. It now returns `GITHUB_RATE_LIMITED`, or `GITHUB_SEARCH_RATE_LIMITED` for a search, with the same suggestion as the next call. A secondary limit answered with 403 and a `Retry-After` header is `GITHUB_RATE_LIMITED` too, and says how long to wait. Any other 403 is still `FORBIDDEN`.
