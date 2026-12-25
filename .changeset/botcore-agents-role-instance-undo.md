---
"lushly-botcore": patch
---

### Fixed

- **`agent_delete` offers an undo only when it can work** ([#5742](https://github.com/lushly-dev/afd/issues/5742)). For an instance started from a role, such as `pm-1`, it named `agent_create`, which accepts only configured agents and failed with `AGENT_NOT_CONFIGURED`. It now names no undo for such an instance. Deleting a configured agent still offers `agent_create`.
