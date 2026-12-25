---
"lushly-botcore": patch
---

### Fixed

- **A stuck LLM runtime no longer blocks `llm_session_destroy` or `agent_stop`** ([#5832](https://github.com/lushly-dev/afd/issues/5832)). Both waited forever for a disconnect that the runtime never confirmed, and the session stayed listed. The disconnect and the closing of the session's own tool host now have five seconds each. The session is removed either way, and the result carries the warning `DISCONNECT_UNCONFIRMED` or `TOOL_HOST_CLOSE_UNCONFIRMED`.
- **A timed-out task says when its turn may still be running** ([#5832](https://github.com/lushly-dev/afd/issues/5832)). If the runtime does not answer the abort, `task_assign` and `task_status` say so, and `task_assign` suggests restarting the agent instead of assigning the task again. The errors of `llm_chat` and `task_assign` then have `turn_may_be_running` in their `details`.
