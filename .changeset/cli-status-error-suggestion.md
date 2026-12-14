---
"@lushly-dev/afd-cli": patch
---

`afd status -f json` now puts a recovery `suggestion` and `retryable` on `data.error` when the saved server cannot be reached, with the same `code` (`CONNECTION_ERROR` or `UNAUTHORIZED`) and `retryable` that `afd connect` fails with ([#5029](https://github.com/lushly-dev/afd/issues/5029)). It still exits 0 with `success: true`, as text mode does. The README now documents that behaviour, `afd validate`'s `VALIDATION_FAILED` and the JSON shapes of `connect`, `disconnect`, `status` and `validate`.
