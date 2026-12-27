---
"@lushly-dev/afd-server": patch
---

Widen the generated index signature in `afd-schema` (`format: 'typescript'`) when an object schema has both named properties and typed `additionalProperties`, including `undefined` for optional fields and documenting the narrower extra-key type in a generated JSDoc comment so the emitted types compile cleanly under `--strict` (#6073).
