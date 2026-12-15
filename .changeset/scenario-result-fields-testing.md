---
"@lushly-dev/afd-testing": patch
---

Reject explicit `null` and bare YAML keys for `expect.warnings`, `expect.alternatives`, `expect.sources`, and `expect.error.details` during scenario parsing instead of silently dropping them (#5257).
