---
"afd-python": patch
---

### Fixed

- **`afd-detail`** returns `VALIDATION_ERROR` with a suggestion when `command` is missing or any name is not text. It checks the whole request before applying the ten-name and output schema limits (#6650).
