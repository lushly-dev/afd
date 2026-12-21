---
"lushly-botcore": patch
---

### Fixed

- **The bloat-sweeper skill's `openPullRequestsByPath` no longer reports `known: true` when `gh pr list` truncates at 200 open PRs or 100 changed files per PR** (lushly-dev/afd#5536); `bloat-sweeper` is now 1.4.3. Small open-PR lists preserve the single `gh pr list` call, truncated lists paginate all open PRs and per-PR files through `gh api graphql`, and failed or incomplete pagination returns `{ byPath: new Map(), known: false }`. The consuming bloat, defect, and test sweeps decline automatic area selection and warn callers to verify candidates by hand when `pullRequestsKnown` is `false`.
