---
"afd-rust": patch
---

### Changed

- Rust validation reuses input keys and formats paths only for errors. Direct calls without an approval hook no longer copy the input and context for a possible retry.
