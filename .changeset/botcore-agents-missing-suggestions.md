---
"lushly-botcore": patch
---

### Fixed

- **Agent commands say what to do next when an agent or task is not found, or state cannot be saved or loaded** ([#5863](https://github.com/lushly-dev/afd/issues/5863)). `AGENT_NOT_FOUND`, `STATE_SAVE_ERROR`, `STATE_LOAD_ERROR` and, except from `task_cancel`, `TASK_NOT_FOUND` came back without a `suggestion`. Every `TASK_NOT_FOUND` now also says `retryable: false`, as `task_cancel` already did.
