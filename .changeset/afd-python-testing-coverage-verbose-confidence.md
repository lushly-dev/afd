---
"afd-python": patch
---

### Fixed

- **`afd.testing` no longer gives three wrong results** ([#6386](https://github.com/lushly-dev/afd/issues/6386)), matching the TypeScript package. `scenario_coverage` counts an expected error once per scenario, ignores repeated or blank names in `known_commands` and `known_errors`, and counts only known names toward the percentage, so it never passes 100. The verbose terminal report shows a step's error message, as the normal report does. `validate_result`, `assert_has_confidence` and `assert_ai_result` refuse a confidence of `NaN`, `True` or `False`, and the two assertions also refuse any value that is not a number from 0 to 1.
