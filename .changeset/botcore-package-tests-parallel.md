---
"lushly-botcore": patch
---

### Changed

- **`scripts/package_tests.py` runs the sibling package and integration suites concurrently** and prints each suite's header and captured output in today's order, preserving exit codes and failure reporting ([#6007](https://github.com/lushly-dev/afd/issues/6007)).
