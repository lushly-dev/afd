---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`'s lane merges `main` without the repository's git hooks** (`git merge --no-verify`), as its other commits already do, so a lane host whose PATH lacks the hook toolchain (`npx`) no longer fails the merge; a merge that stops without conflicts is aborted before the lane reports it, so the slot is never left mid-merge (#4021).
