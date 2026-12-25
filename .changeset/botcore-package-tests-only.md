---
"lushly-botcore": patch
---

### Changed

- **`scripts/package_tests.py --only <file>...` runs named test files of one sibling package** as the whole run does, without its coverage floor, so the repository's added-test proof replays them from the same definition ([#5846](https://github.com/lushly-dev/afd/issues/5846)). A file in none of its packages is refused by name.
