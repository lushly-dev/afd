---
"afd-python": patch
---

### Fixed

- Speed up repeated command input validation by reusing checks for common Pydantic schemas and releasing temporary validation state after each call (#5982).
