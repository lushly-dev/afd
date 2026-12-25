---
"lushly-botcore": patch
---

### Fixed

- **`agent_start` no longer hangs on a stuck LLM runtime** ([#5881](https://github.com/lushly-dev/afd/issues/5881)). After 30 seconds it returns `AGENT_START_TIMEOUT`, and the agent can be started again or deleted. A session that opens after its caller has gone is closed. If the runtime does not confirm that, `llm_session_list` shows it with `close_unconfirmed`, and `llm_session_destroy` closes it.
- **`task_cancel` says when the turn may still be running** ([#5881](https://github.com/lushly-dev/afd/issues/5881)). If the runtime does not answer the abort, the result carries the warning `TURN_STOP_UNCONFIRMED`, and the cancelled `task_assign` advises restarting the agent. After such a cancel or timeout, the agent takes no new task until it is stopped and started: `task_assign` and `task_resume` return `AGENT_RESTART_NEEDED`, and a task for its role goes to another agent.
- **Cancelling a `task_assign` by role removes the agent it was creating** ([#5881](https://github.com/lushly-dev/afd/issues/5881)). The agent stayed in the pool and took up a slot until `agent_delete`.
