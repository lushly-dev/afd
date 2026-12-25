"""The errors that several agent operations return, each worded in one place."""

from __future__ import annotations

from afd import CommandResult, error


def agent_not_found(name: str) -> CommandResult[dict]:
    """The error for an agent name that is not in the pool."""
    return error(
        "AGENT_NOT_FOUND",
        f"Agent {name!r} does not exist",
        suggestion="Use team_status to see the agents that exist, "
        "or agent_create to add one from the config",
    )


def start_timed_out(name: str, limit: float) -> CommandResult[dict]:
    """The error for an agent whose LLM session did not open within *limit* seconds."""
    return error(
        "AGENT_START_TIMEOUT",
        f"The LLM runtime opened no session for agent {name!r} within {limit:g} seconds, so the "
        "agent is not started. If the session still opens, it is closed; llm_session_list shows "
        "it if that fails",
        suggestion="Repeat this call. If it times out again, the runtime is stuck: restart the "
        "process that runs these commands, such as the MCP server, to get a new runtime",
        retryable=True,
    )


def restart_advice(agent: str) -> str:
    """The step for an agent whose session may still be running a turn that was told to stop."""
    return (
        f"Stop agent {agent!r} with agent_stop, then start it with agent_start to give it a "
        "new session"
    )


def restart_needed(agent: str) -> CommandResult[dict]:
    """The error for a task that would run beside a turn that may still be running."""
    return error(
        "AGENT_RESTART_NEEDED",
        f"Agent {agent!r} takes no new task: the LLM runtime did not confirm that an earlier "
        "turn stopped, so it may still be running",
        suggestion=f"{restart_advice(agent)}, and repeat this call",
    )


def task_not_found(task_id: str) -> CommandResult[dict]:
    """The error for a task id that is not tracked."""
    return error(
        "TASK_NOT_FOUND",
        f"No task with id {task_id!r}",
        suggestion="Use task_list to see tracked tasks",
        retryable=False,
    )
