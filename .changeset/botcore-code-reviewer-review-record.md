---
"lushly-botcore": patch
---

### Changed

- **The code-reviewer skill names the factory gateway's review record** (#3470, gateway G2). When a branch goes to the merge lane through the factory gateway, the author records each lane's verdict against the worktree's committed head with `factory-cell call review-record`; the lane and the `factory/review` check read that record, not the pull request body.
