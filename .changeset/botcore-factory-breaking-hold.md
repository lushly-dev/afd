---
"lushly-botcore": minor
---

### Added

- **`issue-check` and cell registration hold a `breaking` issue until its unit's major window opens.** The unit is the one whose next-major epic, `units.<unit>.epic` in the file the new `major_windows` setting of `[plugins.factory]` names (AFD: `scripts/release/major-windows.json`), is the issue's parent; an issue under no unit's epic, or any `breaking` issue while the file is missing or unreadable, is held too, each with a reason that names what to do. Issues now carry their parent, from `gh issue list` and the gateway's `issue-get`. The rule and its messages match `scripts/issue-labels.mjs dispatch` word for word (#4144).
