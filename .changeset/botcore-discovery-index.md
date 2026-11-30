---
"lushly-botcore": patch
---

### Fixed

- **`gate-discipline`'s `check-test-discovery.mjs`** reconciles runners, exemptions and claims on the files in git's index alone, so an untracked file can no longer keep a dead runner or a stale `unrun` entry alive, switch a runner on, or claim a committed test through an import or a Rust `mod`; untracked test files are still checked, so a new one no runner claims fails before `git add` (lushly-dev/afd#3168).
