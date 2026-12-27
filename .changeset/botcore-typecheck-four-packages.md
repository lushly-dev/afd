---
"lushly-botcore": patch
---

### Fixed

- **`agent_start` preserves the suggestion from a failed `llm_session_create`** ([#6031](https://github.com/lushly-dev/afd/issues/6031)). Previously `SESSION_CREATE_ERROR` dropped the underlying error's suggestion (also leaving role-based `task_assign` failures without one). It now forwards the cause's suggestion or provides a fallback. CI's Botcore type check also now covers `botcore-agents`, `botcore-llm`, `botcore-memory` and `botcore-teams`.
