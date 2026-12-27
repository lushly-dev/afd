---
"afd-cpp": patch
---

### Fixed

- **`afd-docs` formats multi-type parameter schemas with ` | `** ([#5884](https://github.com/lushly-dev/afd/issues/5884)). The Type column joins array types in schema order with ` | ` (with `|` escaped for the Markdown table) instead of commas, matching TypeScript and Python.
