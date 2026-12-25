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


def task_not_found(task_id: str) -> CommandResult[dict]:
    """The error for a task id that is not tracked."""
    return error(
        "TASK_NOT_FOUND",
        f"No task with id {task_id!r}",
        suggestion="Use task_list to see tracked tasks",
        retryable=False,
    )
