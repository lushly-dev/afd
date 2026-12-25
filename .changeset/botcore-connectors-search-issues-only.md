---
"lushly-botcore": patch
---

### Fixed

- **`github_search_issues` finds only issues** ([#5927](https://github.com/lushly-dev/afd/issues/5927)). GitHub's issue search covers pull requests too, and they were returned as issues and counted in `total_count`. The connector now adds `is:issue` to the query, and refuses one that asks for pull requests (`is:pr`, `is:pull-request` or `type:pr`) with `INPUT_VALIDATION_FAILED`.
