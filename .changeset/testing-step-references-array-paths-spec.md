---
"afd-spec": patch
---

`spec/scenarios.md` clarifies that unified path lookup (rule 4) applies to both expectations and step references, and `spec/scenarios.json` adds a `stepReferences` shared conformance vector exercising hyphenated bracket array indexes, numeric dot segments, bare bracket segments, nested array lookups, and array `.length` across TypeScript and Python (#5258).
