---
"afd-cpp": patch
---

### Fixed

- **Schema registration now rejects some previously accepted schemas.** As the specification requires, registration checks every intermediate `$ref` for unsupported or invalid keywords. Validation applies the first default along the chain and omits defaulted fields from `missingFields` (#6184).
- **DirectClient** uses the caller's clock for command and pipeline deadlines when supplied (#6184).
- **Skill frontmatter** preserves spaces before an escaped line break and one newline per following blank line in double-quoted strings (#6184).
- **JSON pipelines** reject non-finite `timeoutMs` values before running any steps (#6184).
