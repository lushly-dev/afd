---
"afd-rust": patch
---

### Fixed

- **The journal's context digest names keys as the other languages do** ([`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md#context-digest-no-secrets), [#3169](https://github.com/lushly-dev/afd/issues/3169)): `keys` names the timeout `timeout` (it read `timeoutMs`), now lists `approval` when the context carries approval evidence, and leaves out an `extra` key holding `null`, which has no value. The hash changes for such contexts; replay never compares hashes.
