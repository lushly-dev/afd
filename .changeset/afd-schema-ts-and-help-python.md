---
"afd-python": patch
---

### Fixed

- **`afd-schema` (`format: "typescript"`) emits valid TypeScript matching `@lushly-dev/afd-server`** ([#6076](https://github.com/lushly-dev/afd/issues/6076)). Literal `const` and `enum` values serialize as JSON (`true`, `false`, `null`, double-quoted strings) instead of Python `repr()`, `const: null` is preserved, non-identifier property keys are quoted, union members inside intersections or outer unions are parenthesized, and object schemas with typed `additionalProperties` beside named properties widen their index signature with a JSDoc note (#6073). Open or empty object schemas now emit `Record<string, never>`, and generated type names split on any non-alphanumeric separator while keeping inner capitals, prefixing leading digits with `_`, and disambiguating collisions with numeric suffixes.
- **`afd-help` rejects unknown `format` values with `VALIDATION_ERROR` and reports `filtered: false` for `filter: ""`** ([#6076](https://github.com/lushly-dev/afd/issues/6076)).
