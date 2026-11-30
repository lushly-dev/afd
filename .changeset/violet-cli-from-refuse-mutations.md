---
"@lushly-dev/violet-afd": minor
"@lushly-dev/violet-cli": patch
---

Declare explicit `mutation` metadata on every Violet command definition and refuse mutating commands under `violet --from <dir>` with `MUTATION_REQUIRES_PERSISTENT_DATABASE` instead of silently succeeding against a discarded in-memory database (#2699).
