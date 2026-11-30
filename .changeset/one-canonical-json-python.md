---
"afd-python": patch
---

### Fixed

- **`journal_context_fields` leaves out a value with no canonical JSON form**, such as a cycle or a non-finite number that trusted code set, and names it in `context_omitted`, instead of raising (a cycle) or recording `null` (a non-finite number), as TypeScript does (#1745).
