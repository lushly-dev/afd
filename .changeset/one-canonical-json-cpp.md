---
"afd-cpp": patch
---

### Fixed

- **A journaled context field holding a non-finite number is left out**, named in `contextOmitted`, instead of being kept with the number as `null`, so the entry and its context digest match TypeScript's and Python's, where such a value has no canonical JSON form (`spec/journal.md`, [#1745](https://github.com/lushly-dev/afd/issues/1745)).
