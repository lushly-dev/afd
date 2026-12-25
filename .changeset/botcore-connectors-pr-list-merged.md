---
"lushly-botcore": patch
---

### Fixed

- **`github_pr_list` says which pull requests were merged** ([#5749](https://github.com/lushly-dev/afd/issues/5749)). GitHub's list answer has no `merged` field, so every pull request came back as `merged: false`. The connector now reads `merged_at` when `merged` is missing.
