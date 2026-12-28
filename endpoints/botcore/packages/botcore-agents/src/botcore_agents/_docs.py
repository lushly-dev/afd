"""Documentation strings for the agents plugin."""

AGENTS_DOCS = """\
# Agent Orchestration Commands (Phase 1)

Single-agent lifecycle management with LLM-backed task execution.

| Command | Description |
|---------|-------------|
| `agent_create` | Create an agent from config (does not start it) |
| `agent_delete` | Delete a stopped agent from the pool |
| `agent_start` | Start an agent — creates an LLM session |
| `agent_stop` | Stop an agent — destroys session, cancels tasks |
| `agent_status` | Get agent health snapshot |
| `agent_heartbeat` | Update heartbeat timestamp, return health |
| `task_assign` | Assign a task to a running agent (sync execution) |
| `task_resume` | Resume a pending restored task with a running agent |
| `task_status` | Get task details by ID, with partial output while running |
| `task_list` | List tracked tasks, optionally filtered by status or agent |
| `task_cancel` | Cancel a pending, assigned, or running task by ID |
| `team_status` | Get a team-wide overview of all agents and task counts |
| `state_save` | Persist orchestrator state to configured backend |
| `state_load` | Restore orchestrator state from configured backend |

## Quick Start

```python
# 1. Create and start an agent defined in botcore.toml
await agent_create(name="researcher")
await agent_start(name="researcher")

# 2. Assign a task
result = await task_assign(description="Find performance issues", agent="researcher")
print(result)  # {"task_id": "...", "status": "completed", "result": "..."}

# 3. Check status
await agent_status(name="researcher")
await agent_heartbeat(name="researcher")

# 4. Clean up
await agent_stop(name="researcher")
await agent_delete(name="researcher")
```

## When the LLM Runtime Stops Answering

`agent_stop` still finishes: it carries the warning `DISCONNECT_UNCONFIRMED` or
`TOOL_HOST_CLOSE_UNCONFIRMED` for what was not confirmed in time. `task_cancel` still cancels, and
carries the warning `TURN_STOP_UNCONFIRMED`. A task that was cancelled or timed out says when its
turn may still be running: its error's `details` hold `turn_may_be_running`. That agent takes no
new task (`AGENT_RESTART_NEEDED`) until you stop and start it, which gives it a new session.

`agent_start` gives up after 30 seconds with `AGENT_START_TIMEOUT`, and the agent stays stopped:
start it again or delete it. A session that opens after that is closed; if the runtime does not
confirm it, `llm_session_list` shows it with `close_unconfirmed`, and `llm_session_destroy`
closes it. If starts keep timing out, restart the process that runs these commands.

## When Changes to One Agent Overlap

One agent's start, stop and delete never overlap: a second change is refused at once, never
queued. While an agent starts, `agent_stop` returns `AGENT_STARTING`; while it stops,
`agent_start` and `agent_stop` return `AGENT_STOPPING`. It takes no task during either. Wait for
the first call to finish, then repeat yours. After cancelling an `agent_start`, check
`agent_status`: the agent runs if its session had already opened. Cancelling a `task_assign`
that is still creating an agent for its `role` removes that agent, and so does a start that
raises an exception. If the new agent is taken, stopped or deleted before the task begins, the
call looks for an agent again, so it can start another one.

`state_load` replaces every agent, so it returns `AGENTS_RUNNING`, naming them, unless every
agent is stopped. Stop them with `agent_stop`, then load again.

## Streaming Task Progress

`task_assign_stream(description, agent="", role="", priority=5)` and
`task_resume_stream(task_id, agent="", role="")` (in `botcore_agents.commands`)
run the same task as afd stream chunks: a progress chunk naming the task id and
agent, the agent's chat progress (tools started), `{"text", "message_id",
"task_id"}` data chunks as the reply arrives, then a complete chunk with what
`task_assign` returns, or an error chunk. `task_assign` and `task_resume`
collect these streams. Closing a stream early aborts the agent's chat turn and
marks the task `cancelled`. They are not registered commands, because
registered commands can be bridged into Copilot tools.

```python
async for chunk in task_assign_stream("Summarize the open PRs", agent="researcher"):
    if chunk.type == "data":
        print(chunk.data["text"], end="")
```

While a task runs, `task_status` also returns `partial_result` (the reply text
streamed so far; the messages of a tool-using turn are separated by a blank
line, and the newest piece shows once the next one arrives) and
`progress_message` (the latest progress, such as `Message sent` or
`Running grep`). They are kept in memory only and dropped when the task
finishes or its agent is stopped; a task restored from saved state restarts
from `pending`.

## Configuration

```toml
[tool.botcore.plugins.agents]
default_model = "<model-id>"  # required; pick an id from llm_model_list
max_agents = 10

[tool.botcore.plugins.agents.state]
enabled = true
path = ".botcore/orchestrator-state.json"
retention_hours = 168
autosave = true

[tool.botcore.plugins.agents.agents.researcher]
name = "researcher"
model = "<model-id>"  # optional; overrides default_model
skills = ["dev_test", "dev_lint"]
max_concurrent_tasks = 2
system_prompt = "You are a research agent."
```

`default_model` has no built-in value. Model IDs are account-specific in the
Copilot runtime; run `llm_model_list` to see the IDs you can use. If neither
`default_model` nor the agent's `model` is set, `agent_start` returns
`CONFIG_ERROR`.
"""
