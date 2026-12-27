---
"afd-rust": patch
---

### Fixed

- Frontmatter now rejects integers too large for a finite number instead of reading them as text (#6189).
- MCP tools omit an unset JSON Schema `type` and preserve literal values in `default` and `enum` (#6189).
