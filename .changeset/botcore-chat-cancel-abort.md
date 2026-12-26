---
"lushly-botcore": patch
---

### Fixed

- **Cancelling a direct `llm_chat` call stops its turn** ([#5973](https://github.com/lushly-dev/afd/issues/5973)). When an MCP client cancelled the call, the abort could be cut off before the LLM runtime got it, and the turn ran on. The cancelled call now sends the abort and waits up to five seconds for the answer before it ends. If none comes, `botcore-agents` gives that session no new task, as after an unanswered `task_cancel`.
