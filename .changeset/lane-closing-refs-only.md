---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` closing references**: `fold_message` now rewrites GitHub closing keywords (`Closes`/`Fixes`/`Resolves`) to `Refs` in folded commits for GitHub mode as well as bare trunk, and `lane_merge` ejects any pull request whose `closingIssuesReferences` includes an unlisted, cross-repository, or truncated closing link before enqueueing (#4682).
