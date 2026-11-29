---
"lushly-botcore": minor
---

### Added

- **`bloat-sweeper` defect mode (v1.3.1):** Added a `defects` sweep mode and `scripts/defect-sweep.mjs` (re-derived under MIT from Lushly's `do-sweep`) that ranks hotspot source files by size and recent churn and gates GitHub issue filing on a real failing test confined inside the repository, referenced by the test command, attached to the issue with `type:bug` and validated triage labels (#2832, #3136).
- **`botcore-factory` generated-table regeneration:** Validated unique `[[plugins.factory.regenerate]]` names so multiple regenerators (such as provenance records and generated Markdown tables) compose in a single merge (#3084).
