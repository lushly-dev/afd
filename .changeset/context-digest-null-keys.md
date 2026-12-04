---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-server": patch
---

The journal's context digest leaves a key holding `null` out of `keys`, and `journalContextFields` no longer keeps a declared context field holding `null`: `null` is no value (`spec/journal.md`, `spec/context-fields.md`, #3169). The hash changes for contexts with such a key; replay never compares hashes.
