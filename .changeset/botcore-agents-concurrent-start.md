---
"lushly-botcore": patch
---

### Fixed

- **Two `agent_start` calls at once open one LLM session** ([#5741](https://github.com/lushly-dev/afd/issues/5741)). Both calls used to succeed, and `agent_stop` closed only the last session. The second is now refused with `AGENT_ALREADY_STARTED`, and `agent_delete` is refused with `AGENT_MUST_BE_STOPPED` while a start is still opening its session.
