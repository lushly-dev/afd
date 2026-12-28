---
"lushly-botcore": patch
---

### Fixed

- **`task_assign` checks the priority before it starts an agent** ([#6289](https://github.com/lushly-dev/afd/issues/6289)). A priority outside 1 to 10 started an agent for the role, then raised an exception. It now returns `INVALID_PRIORITY` and starts nothing.
- **A task for a `role` no longer fails because its new agent was taken** ([#6289](https://github.com/lushly-dev/afd/issues/6289)). With `autosave` on, another call could take, stop or delete the agent while its start was being saved. `task_assign` and `task_resume` now look for an agent again, at most `max_agents` + 1 times.
- **An agent whose start raises an exception no longer keeps a place in the pool** ([#6289](https://github.com/lushly-dev/afd/issues/6289)) when `task_assign` or `task_resume` was starting it for a `role`.
- **Four agent errors say what to do next** ([#6289](https://github.com/lushly-dev/afd/issues/6289)): `AGENT_ALREADY_STARTED`, `AGENT_NOT_STARTED` from `agent_stop` and `agent_heartbeat`, and `AGENT_AT_CAPACITY`.
