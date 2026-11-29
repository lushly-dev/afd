---
"lushly-botcore": minor
---

### Added

- **`disk-remove-proof`** removes a worktree the test-effectiveness proof made on a commit no branch holds, which tier 2 keeps as work. The proof marks it as it creates it, with `git worktree add --lock --reason "botcore-proof pid=<pid> started=<seconds>"`; the command removes it when that process asks (it is the caller, or started the caller), or once the process is gone, and without a path removes every such worktree of a repository whose run was cut off. `disk-report` shows a marked worktree as `managed_by: "proof"` with its process, and every `disk-reclaim`, the hourly job's daily one included, removes a cut-off one as a `proof` action. A worktree without the mark, on any commit, is never touched (#3183).
