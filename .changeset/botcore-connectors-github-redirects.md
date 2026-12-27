---
"lushly-botcore": patch
---

### Fixed

- **GitHub connector writes fail instead of succeeding when redirected** ([#6030](https://github.com/lushly-dev/afd/issues/6030)). A 3xx redirect on a write now fails with `WRITE_REDIRECTED`, states that nothing was written and the repository may have been renamed, includes the redirect address in `suggestion` when sent, and never repeats the write at the new address. Read redirects are followed only within the connector's own base URL (`https://api.github.com` for GitHub) and fail with `REDIRECT_ERROR` otherwise instead of returning an empty result. Accepted GitHub writes whose response omits the created item's positive integer `number` or `id` now report unclear details instead of returning `0`.
