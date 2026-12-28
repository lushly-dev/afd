---
"afd-rust": patch
---

### Fixed

- Long-running servers clear expired idempotency results on the next insert. Task polls skip unnecessary JSON parsing, and file journals read backward for the first append and the latest entry (#6271).
