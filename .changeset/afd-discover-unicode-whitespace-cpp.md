---
"afd-cpp": patch
---

### Fixed

- **`afd-discover` treats Unicode whitespace like ASCII whitespace** ([#6808](https://github.com/lushly-dev/afd/issues/6808)). Search queries split on JavaScript `\s` whitespace code points (including nonbreaking space `U+00A0`) instead of only ASCII bytes, and first-sentence truncation splits on a period followed by any equivalent whitespace.
