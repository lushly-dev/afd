---
"lushly-botcore": minor
---

### Added

- Add opt-in `--prove-added` proof mode (with optional `--with`) to `gate-discipline`'s `report-test-changes.mjs` (via `report-test-changes-proof.mjs`), extracting added test cases across JavaScript/TypeScript, Python, Rust, C++ and scenarios and classifying each against the base source (`failed-as-expected`, `passed-without-the-change`, `failed-otherwise`, `could-not-replay`), plus reviewer guidance in `code-reviewer` and `gate-discipline`.
