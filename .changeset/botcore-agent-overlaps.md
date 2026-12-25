---
"lushly-botcore": patch
---

### Fixed

- **Overlapping `agent_stop`, `agent_start` and `state_load` no longer lose an LLM session** ([#5831](https://github.com/lushly-dev/afd/issues/5831)). A restart between two stops, or a state load while an agent was running or starting, left a session open with nothing tracking it. While an agent stops, `agent_start` and `agent_stop` now return `AGENT_STOPPING`, and so does `task_assign`. `state_load` returns `AGENTS_RUNNING`, naming the agents, until every agent is stopped.
- **`agent_stop` says when the agent is still starting** ([#5831](https://github.com/lushly-dev/afd/issues/5831)). It answered `AGENT_NOT_STARTED`, and the agent then started. It now returns `AGENT_STARTING` and says how to stop it.
- **A cancelled `llm_session_create` closes the tool host it built** ([#5831](https://github.com/lushly-dev/afd/issues/5831)). Cancelling an `agent_start` that never finishes left that host's plugins open.
