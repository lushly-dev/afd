---
"afd-python": patch
---

### Fixed

- **`afd.testing.__dir__`** lists the lazy pytest fixtures (`command_context`, `isolated_registry`, `mock_server`) without importing `pytest` eagerly, so `pytest_plugins = ["afd.testing"]` discovers them (#3177).
