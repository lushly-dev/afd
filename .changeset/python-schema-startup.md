---
"afd-python": patch
---

### Changed

- Python servers start faster when commands share a Pydantic input model. Each command still gets an independent schema (#5988).
