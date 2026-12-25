"""Which agents are opening or closing their LLM session, so that no other change overlaps.

A change that meets another one of the same agent is refused at once and never waits, so a
stuck session cannot hold up its caller. Callers check ``refusal`` and enter ``change``
without awaiting in between; on one event loop that makes the pair atomic.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal

from afd import CommandResult, error

_RUNNING_COMMAND = {"starting": "agent_start", "stopping": "agent_stop"}
_NEXT_STEP = {
    ("starting", "start"): "check agent_status",
    ("starting", "stop"): "use agent_stop. If it does not finish, cancel the call that is "
    "starting the agent, then check agent_status",
    ("starting", "delete"): "use agent_stop",
    ("starting", "task"): "repeat this call",
    ("stopping", "start"): "use agent_start",
    ("stopping", "stop"): "check agent_status",
    ("stopping", "delete"): "use agent_delete",
    ("stopping", "task"): "use agent_start and repeat this call",
}


class AgentLifecycle:
    """The session change each agent is in, if any."""

    def __init__(self) -> None:
        self._changes: dict[str, Literal["starting", "stopping"]] = {}

    def __contains__(self, name: str) -> bool:
        return name in self._changes

    @contextmanager
    def change(self, name: str, change: Literal["starting", "stopping"]) -> Iterator[None]:
        """Mark *name* as in *change* until its session is open or closed, or that failed."""
        self._changes[name] = change
        try:
            yield
        finally:
            del self._changes[name]

    def refusal(
        self, name: str, action: Literal["start", "stop", "delete", "task"]
    ) -> CommandResult[dict] | None:
        """The error for *action* on an agent that is in a change; None if it is in none."""
        change = self._changes.get(name)
        if change is None:
            return None
        if action == "delete":
            code = "AGENT_MUST_BE_STOPPED"
        elif (change, action) == ("starting", "start"):
            code = "AGENT_ALREADY_STARTED"
        else:
            code = f"AGENT_{change.upper()}"
        return error(
            code,
            f"Agent {name!r} is still {change}",
            suggestion=f"Wait for {_RUNNING_COMMAND[change]} to finish, "
            f"then {_NEXT_STEP[change, action]}",
        )
