---
"afd-rust": patch
---

### Fixed

- **The journal's context digest hashes canonical JSON as TypeScript writes it** ([#3140](https://github.com/lushly-dev/afd/issues/3140)): the hashed text comes from the crate's canonical JSON (`nearest`), so object keys sort by UTF-16 code units and numbers are spelled as JavaScript spells them (`1.0` is `1`, `1e21` is `1e+21`), where it was serde_json's text with keys in byte order. The names in `keys` and in `context_omitted` are sorted by UTF-16 code units too. Values with only ASCII keys and safe integers (within ±(2^53 − 1)) hash as before.
- **An approval token whose `iat` or `exp` is not a whole number within ±(2^53 − 1) is `malformed`** ([#3054](https://github.com/lushly-dev/afd/issues/3054)), so the approval summary never truncates a fractional time; `1793016000000.0` is still accepted.
