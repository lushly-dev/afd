---
"@lushly-dev/afd-core": patch
---

Pass `--state=all` in `GitHubConnector.prList` when `filters.state` is `'all'`, matching `issueList` so `gh pr list` returns open, closed, and merged pull requests instead of defaulting to open only (#6073).
