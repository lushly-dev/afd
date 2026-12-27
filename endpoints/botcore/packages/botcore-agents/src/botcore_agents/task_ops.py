"""Task records, listing, cancellation, and team status for the agent orchestrator.

``TaskOperationsMixin`` backs ``task_list``, ``task_cancel``, and ``team_status``, and records
when a task begins and ends for ``task_stream``. ``AgentOrchestrator`` mixes it in so
``orchestrator.py`` stays within the file-size budget.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal

from afd import CommandResult, Warning, error, success
from botcore_llm.session import turn_may_be_running

from .errors import restart_advice, task_not_found
from .models import AgentState, Task

if TYPE_CHECKING:
    from .config import AgentsPluginConfig
    from .lifecycle import AgentLifecycle

VALID_TASK_STATUSES: frozenset[str] = frozenset(
    {"pending", "assigned", "running", "completed", "failed", "cancelled"}
)
TERMINAL_TASK_STATUSES: frozenset[str] = frozenset({"completed", "failed", "cancelled"})


async def stop_pump(pump: asyncio.Task[None]) -> None:
    """Cancel a chat pump and wait until its turn's abort is answered or given up.

    Several callers may stop one pump, and any of them may itself be cancelled. One cancel is
    enough: the chat stream finishes its abort before it ends.
    """
    if not pump.done():
        if not pump.cancelling():
            pump.cancel()
        await asyncio.wait({pump})


class TaskOperationsMixin:
    """Task listing, cancellation, and team-wide status; mixed into ``AgentOrchestrator``."""

    _config: AgentsPluginConfig
    _agents: dict[str, AgentState]
    _lifecycle: AgentLifecycle
    _tasks: dict[str, Task]
    _progress: dict[str, dict[str, str]]
    _cancel_events: dict[str, asyncio.Event]
    _active_runs: dict[str, asyncio.Task[None]]

    if TYPE_CHECKING:

        async def _autosave_if_configured(self, reason: str) -> None: ...

    def _release_task_from_agent(self, state: AgentState, task_id: str) -> None:
        """Remove *task_id* from *state*'s active list and update its idle/busy health."""
        if task_id in state.active_tasks:
            state.active_tasks.remove(task_id)
        if state.health.status != "stopped":
            if state.health.current_task == task_id or not state.active_tasks:
                state.health.current_task = state.active_tasks[0] if state.active_tasks else ""
            state.health.status = "idle" if not state.active_tasks else "busy"

    async def _begin_task(self, task: Task, agent: str) -> tuple[AgentState, dict[str, str]]:
        """Mark *task* running on *agent* and the agent busy; return state and progress entry."""
        state = self._agents[agent]
        task.assigned_agent = agent
        task.status = "running"
        task.started_at = datetime.now(UTC)
        task.completed_at = None
        self._tasks.setdefault(task.id, task)
        if task.id not in state.active_tasks:
            state.active_tasks.append(task.id)
        progress = {"partial_result": "", "progress_message": f"Started on {agent}"}
        self._progress[task.id] = progress
        state.health.status = "busy"
        state.health.current_task = task.id
        await self._autosave_if_configured(f"task_started:{task.id}")
        return state, progress

    async def _finish_task(
        self,
        task: Task,
        state: AgentState,
        status: Literal["completed", "failed", "cancelled"],
        result: str,
        suggestion: str = "",
        details: dict[str, Any] | None = None,
    ) -> CommandResult[dict]:
        """Record a task outcome and free the agent (*state* from ``_begin_task``).

        Unless the task completed, *suggestion* replaces the usual advice and *details* go
        with it.
        """
        agent = state.health.name
        # After a state restore the id may belong to a new run of the task; leave its progress.
        if self._tasks.get(task.id) is task:
            self._progress.pop(task.id, None)
        # stop_agent or cancel_task may already have cancelled the task.
        if task.status != "cancelled":
            task.status = status
            task.result = result
        task.completed_at = task.completed_at or datetime.now(UTC)
        if task.status == "completed":
            state.health.tasks_completed += 1
        elif task.status == "failed":
            state.health.tasks_failed += 1

        self._release_task_from_agent(state, task.id)
        await self._autosave_if_configured(f"task_finished:{task.id}")

        if task.status == "failed":
            return error(
                "TASK_EXECUTION_ERROR",
                f"Task failed: {task.result}",
                suggestion=suggestion
                or "Check the agent with agent_status, then assign the task again",
                details=details,
            )
        if task.status == "cancelled":
            return error(
                "TASK_CANCELLED",
                f"Task {task.id} was cancelled before it completed"
                + (". The turn may still be running" if details else ""),
                suggestion=suggestion or "Assign the task again with task_assign",
                details=details,
            )
        return success(
            data={
                "task_id": task.id,
                "status": task.status,
                "result": task.result,
                "agent": agent,
            },
            reasoning=f"Task {task.id} completed by agent {agent!r}",
        )

    async def _abort_live_run(self, task_id: str) -> None:
        """Signal and abort any in-flight chat pump for *task_id* before releasing its slot."""
        cancel_event = self._cancel_events.get(task_id)
        if cancel_event is not None:
            cancel_event.set()
        pump = self._active_runs.get(task_id)
        if pump is not None:
            await stop_pump(pump)

    def list_tasks(
        self,
        status: str | None = None,
        agent: str | None = None,
    ) -> CommandResult[dict]:
        """List tracked tasks, optionally filtered by status or assigned agent."""
        if status and status not in VALID_TASK_STATUSES:
            valid = ", ".join(sorted(VALID_TASK_STATUSES))
            return error(
                "INVALID_STATUS",
                f"Unknown task status {status!r}",
                suggestion=f"Use one of: {valid}",
                retryable=False,
            )

        items: list[dict] = []
        for task in self._tasks.values():
            if status and task.status != status:
                continue
            if agent and task.assigned_agent != agent:
                continue
            data = task.model_dump(mode="json")
            if task.status == "running" and task.id in self._progress:
                data.update(self._progress[task.id])
            items.append(data)

        return success(
            data={"tasks": items, "count": len(items)},
            reasoning=f"Found {len(items)} task(s)",
        )

    async def cancel_task(self, task_id: str) -> CommandResult[dict]:
        """Cancel a pending, assigned, or running task."""
        if task_id not in self._tasks:
            return task_not_found(task_id)

        task = self._tasks[task_id]
        if task.status in TERMINAL_TASK_STATUSES:
            return error(
                "TASK_NOT_CANCELLABLE",
                f"Task {task_id!r} is already {task.status} and cannot be cancelled",
                suggestion="Use task_list to see active or pending tasks",
                retryable=False,
            )

        task.status = "cancelled"
        task.completed_at = datetime.now(UTC)
        self._progress.pop(task_id, None)

        # Shielded: the agent is freed even if this call is itself cancelled.
        return await asyncio.shield(self._settle_cancel(task))

    async def _settle_cancel(self, task: Task) -> CommandResult[dict]:
        """Stop the run of a task marked cancelled, free its agent and report the outcome."""
        agent_name = task.assigned_agent
        state = self._agents.get(agent_name)
        session_id = state.session_id if state else ""

        # Abort the in-flight chat turn before freeing the agent slot so no live SDK turn
        # continues after cancellation reports success (even if a stream consumer is paused).
        await self._abort_live_run(task.id)

        if state is not None:
            self._release_task_from_agent(state, task.id)

        warnings: list[Warning] = []
        # A stop that overlaps this cancel gives its own warning.
        if turn_may_be_running(session_id) and agent_name not in self._lifecycle:
            warnings.append(
                Warning(
                    code="TURN_STOP_UNCONFIRMED",
                    message="The LLM runtime did not confirm that the turn stopped, so it may "
                    f"still be running. {restart_advice(agent_name)}. Until then it takes no new "
                    "task",
                )
            )

        await self._autosave_if_configured(f"task_cancel:{task.id}")
        return success(
            data={
                "task_id": task.id,
                "status": "cancelled",
                "cancelled": True,
                "agent": agent_name,
            },
            reasoning=". ".join([f"Task {task.id} cancelled", *(w.message for w in warnings)]),
            warnings=warnings or None,
        )

    def get_team_status(self) -> CommandResult[dict]:
        """Return a team-wide status overview across all agents and tasks."""
        now = datetime.now(UTC)
        agents: list[dict] = []
        for state in self._agents.values():
            uptime = (now - state.started_at).total_seconds() if state.started_at else 0.0
            health = state.health.model_copy(update={"uptime_seconds": uptime})
            agents.append(health.model_dump(mode="json"))

        active_tasks = sum(1 for t in self._tasks.values() if t.status == "running")
        pending_tasks = sum(1 for t in self._tasks.values() if t.status in {"pending", "assigned"})
        return success(
            data={
                "agents": agents,
                "agent_count": len(agents),
                "active_tasks": active_tasks,
                "pending_tasks": pending_tasks,
                "total_tasks": len(self._tasks),
            },
            reasoning=(
                f"Team status: {len(agents)} agent(s), "
                f"{active_tasks} running, {pending_tasks} pending"
            ),
        )
