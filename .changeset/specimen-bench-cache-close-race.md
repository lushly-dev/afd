---
"@lushly-dev/specimen": patch
---

Keep `startBenchServer().close()` (and `serveSpecimens().close()`) waiting until Vite's zero-dependency `onCrawlEnd` optimizer commit, async `deps_temp_* -> deps` rename, and post-commit temp cleanup on the bench cache directory settle before removing the temporary bench root, preventing intermittent `ENOTEMPTY` failures and late cache recreation while propagating genuine removal errors without retries (#5469).
