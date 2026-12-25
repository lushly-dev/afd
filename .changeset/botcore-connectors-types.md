---
"lushly-botcore": patch
---

### Fixed

- **A GitHub write answered with JSON `null` no longer crashes the command** ([#5845](https://github.com/lushly-dev/afd/issues/5845)). `github_issue_create`, `github_issue_comment`, `github_pr_create` and `github_pr_review` raised `AttributeError` when GitHub accepted the write but sent `null` as its body. They now return a success with no data, and its reasoning says to check GitHub before sending the write again. The commands' return types also name what they return, and CI type-checks `botcore-connectors`.
