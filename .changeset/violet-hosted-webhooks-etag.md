---
"@lushly-dev/violet-runtime": minor
"@lushly-dev/violet-afd": minor
"@lushly-dev/violet-core": patch
---

Add HTTP ETag and `If-None-Match` conditional revalidation to `@lushly-dev/violet-runtime` (`CacheEntry.etag`, `TokenCache.set(..., etag?)`, revalidation on `load`, `switchNode`, and `preload`, and `Cache-Control: no-store` handling). Cached entries that carry an ETag now revalidate via `If-None-Match` on `load`, `switchNode`, and `preload` even within `cacheTtl` so live theme switchers detect server updates immediately, and propagate network/HTTP errors on revalidation rather than silently returning stale tokens during an outage; servers that return no ETag keep the existing TTL-only cache behavior. Also document `If-None-Match` and `304 Not Modified` on `GET /api/v1/nodes/{id}/tokens` in `buildOpenApiSpec()`, and export the webhook signing, URL policy, and dispatcher utilities from `@lushly-dev/violet-afd` (#3718, #3719).
