---
"lushly-botcore": patch
---

### Changed

- **`docs-lint`**, **`dev-check-size`**, **`dev-check-paths`**, **`skill-lint`** and the Python import scanners (**`dev-circular-imports`**, **`dev-dep-graph`**, **`dev-unused-deps`**) now prune `node_modules`, virtual environments, VCS and build-output directories before entering them via a shared `botcore.utils.walk.walk_files` helper, and `dev_check_size(staged_only=True)` inspects staged files directly without walking the workspace (#6010).
