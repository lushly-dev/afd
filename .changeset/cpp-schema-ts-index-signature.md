---
"afd-cpp": patch
---

### Fixed

- **`afd-schema` (`format: "typescript"`) and `generate_input_types` widen typed extra-key index signatures beside named properties** ([#6219](https://github.com/lushly-dev/afd/issues/6219)). When an object schema declares both named properties and a typed `additionalProperties` schema other than `unknown`, `[key: string]` now unions the extra-key type with every named property's type (plus `undefined` when any named property is optional) and adds a JSDoc comment documenting the narrower extra-key type, matching `@lushly-dev/afd-server` (#6073).
