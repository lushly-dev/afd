---
"afd-python": minor
---

### Added

- Use `includeOutputSchema: false` on `afd-detail` to skip large output schemas. Pass `true` to fetch one in full or up to 32,768 bytes across several commands. Leaving the option unset preserves existing responses (#6447).
