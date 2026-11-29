---
"afd-python": patch
---

### Fixed

- **The journal shares approvals' canonical JSON, so its key order is JavaScript's** ([#3140](https://github.com/lushly-dev/afd/issues/3140)). `afd.core.journal.canonical_json`, which the context digest, the context-field cap and the output-budget measure use, sorted object keys by code point; it now sorts them by UTF-16 code units, as TypeScript, Rust and C++ do, through the one encoder approvals use (`afd.core._canonical_json`, in its lenient mode: an integer beyond 2^53 is written as the nearest double, a non-finite number as `null`). A context value with a key beyond U+FFFF beside one from U+E000 to U+FFFF now gets the same `contextDigest.hash` as in the other languages. The names in the digest's `keys` and in `context_omitted` are sorted the same way. Byte lengths are unchanged.
- **Approval tokens carry whole epoch milliseconds** ([#3054](https://github.com/lushly-dev/afd/issues/3054)): `create_approval_middleware` refuses a `ttl_ms` that is not a whole number (`60000.0` is one; `500.5` is refused), and a token whose `iat` or `exp` is not a whole number within ±(2^53 − 1) is `malformed`, so the approval summary's `issuedAt` and `expiresAt` match the other languages.
