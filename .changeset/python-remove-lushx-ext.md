---
"afd-python": minor
---

### Breaking changes

- **`afd.lushx_ext` removed from the `afd` wheel** ([#1759](https://github.com/lushly-dev/afd/issues/1759)): the multi-language repository linter (`AFDLinter`, `ambient`, `ts_scan`) moved to `alfred.linter`, and the retired `lushx.extensions` entry point (`afd.lushx_ext:register`) was dropped. Update imports from `afd.lushx_ext.linters` to `alfred.linter`.

### Removed

- **`afd.lushx_ext` and the `lushx.extensions` entry point** (`afd = "afd.lushx_ext:register"`) were removed from the `afd` runtime wheel; the multi-language linter now lives in `alfred.linter` ([#1759](https://github.com/lushly-dev/afd/issues/1759)).
