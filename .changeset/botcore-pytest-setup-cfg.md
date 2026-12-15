---
"lushly-botcore": patch
---

### Fixed

- **`check-test-discovery.mjs` now reads pytest `[tool:pytest]` settings (`testpaths`, `norecursedirs`) from `setup.cfg`** in pytest's configuration precedence order (`pytest.ini`, `pyproject.toml`, `tox.ini`, `setup.cfg`, including an empty `pytest.ini` taking precedence), anchors pytest section headers across TOML and INI configs, matches `[tool:pytest]` only in `setup.cfg` and `[pytest]` only in `pytest.ini`/`tox.ini`, parses whitespace-separated single- and multi-line INI values without splitting on commas, and activates `setup.cfg` in no-CI discovery only when `[tool:pytest]` is configured so unrelated `setup.cfg` files do not falsely claim tests (lushly-dev/afd#5252).
