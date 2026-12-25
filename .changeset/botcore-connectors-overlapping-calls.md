---
"lushly-botcore": patch
---

### Fixed

- **Two GitHub calls at once on one connector each wait by their own rate limit** ([#5854](https://github.com/lushly-dev/afd/issues/5854)). When a search and a normal API call overlapped, a retry could wait for the other call's limit to reset, so it waited too long or not long enough. Each call now uses its own path and status to choose its wait.
