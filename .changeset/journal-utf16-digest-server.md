---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-server": patch
---

The journal's context digest writes its canonical JSON member by member ([#3140](https://github.com/lushly-dev/afd/issues/3140)): `canonicalJson` in `@lushly-dev/afd-core`'s journal sorted keys and then stringified a rebuilt object, which put integer-like keys (`"9"`, `"10"`) first in numeric order and dropped a `__proto__` key. It now writes keys in UTF-16 code-unit order, as `spec/journal.md` says and Python, Rust and C++ do, so a journaled context value with such keys gets a different `contextDigest.hash` than before. Approval tokens carry whole epoch milliseconds, so the approval summary reports the same `issuedAt` and `expiresAt` as in Python, Rust and C++ ([#3054](https://github.com/lushly-dev/afd/issues/3054)). `createApprovalMiddleware` refuses a `ttlMs` that is not a whole number (it accepted `500.5`), a token and an elicitation hold are issued from the clock reading rounded down, a token whose `iat` or `exp` is not a safe integer is `malformed`, and a hold whose signed expiry is not a whole number is asked again.
