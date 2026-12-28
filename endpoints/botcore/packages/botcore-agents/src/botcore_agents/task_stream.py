"""Task progress streaming — run an agent task as afd stream chunks.

``stream_assign`` and ``stream_resume`` back ``AgentOrchestrator.assign_task_stream``
and ``resume_task_stream``; ``assign_task`` and ``resume_task`` collect them. The
streams are not registered commands: registered commands can be bridged into
Copilot tools, which must return a single CommandResult.

This module is the orchestrator's task-execution path, split out of
``orchestrator.py`` for its line limit, so it uses the orchestrator's private
helpers (``_resolve_execution_target``, ``_begin_task``, ``_finish_task``).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncGenerator
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

from afd import CommandResult, error, success
from afd.core.errors import CommandError
from afd.core.streaming import (
    CompleteChunk,
    DataChunk,
    ErrorChunk,
    ProgressChunk,
    StreamChunk,
    create_complete_chunk,
    create_data_chunk,
    create_error_chunk,
    create_progress_chunk,
)
from botcore_llm.chat_stream import llm_chat_stream
from botcore_llm.session import turn_may_be_running
from pydantic import ValidationError

from .errors import restart_advice, task_not_found
from .models import AgentState, Task
from .task_ops import stop_pump

if TYPE_CHECKING:
    from .orchestrator import AgentOrchestrator

logger = logging.getLogger(__name__)


def _error_chunk(result: CommandResult[Any], chunks_before_error: int = 0) -> StreamChunk:
    err = result.error or CommandError(
        code="TASK_EXECUTION_ERROR",
        message="Task failed without error details",
        suggestion="Check task_status, then assign the task again",
    )
    return create_error_chunk(err, chunks_before_error=chunks_before_error)


def _terminal_chunk(
    result: CommandResult[dict], data_chunks: int, duration_ms: float
) -> StreamChunk:
    if not result.success:
        return _error_chunk(result, chunks_before_error=data_chunks)
    return create_complete_chunk(
        total_chunks=data_chunks,
        total_duration_ms=duration_ms,
        data=result.data,
        reasoning=result.reasoning,
    )


class _DoneSentinel:
    pass


_DONE = _DoneSentinel()
_QueueItem: TypeAlias = StreamChunk | tuple[Literal["error"], Exception] | _DoneSentinel


async def _pump_chat(
    session_id: str,
    description: str,
    queue: asyncio.Queue[_QueueItem],
) -> None:
    """Drain ``llm_chat_stream`` into *queue* so cancellation can abort it immediately."""
    try:
        async with contextlib.aclosing(llm_chat_stream(session_id, description)) as chat:
            async for chunk in chat:
                await queue.put(chunk)
    except Exception as exc:
        await queue.put(("error", exc))
    else:
        await queue.put(_DONE)


async def _get_or_cancel(
    queue: asyncio.Queue[_QueueItem],
    cancel_event: asyncio.Event,
) -> tuple[bool, _QueueItem]:
    """Wait for the next queued item, or return ``(True, _DONE)`` once *cancel_event* fires."""
    if cancel_event.is_set():
        return True, _DONE
    next_item = asyncio.create_task(queue.get())
    cancelled = asyncio.create_task(cancel_event.wait())
    try:
        done, _ = await asyncio.wait({next_item, cancelled}, return_when=asyncio.FIRST_COMPLETED)
        if cancelled in done:
            next_item.cancel()
            with contextlib.suppress(BaseException):
                await next_item
            return True, _DONE
        cancelled.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await cancelled
        return False, next_item.result()
    except BaseException:
        for pending in (next_item, cancelled):
            if not pending.done():
                pending.cancel()
            with contextlib.suppress(BaseException):
                await pending
        raise


async def _run(
    orch: AgentOrchestrator, task: Task, agent: str
) -> AsyncGenerator[StreamChunk, None]:
    """Execute *task* on *agent*, forwarding the agent's chat stream."""
    # Register the cancel signal before the first await so cancellation during _begin_task's
    # autosave is never missed and never leaves _run indexing a popped progress entry.
    state = orch._agents[agent]
    cancel_event = asyncio.Event()
    orch._cancel_events[task.id] = cancel_event
    pump: asyncio.Task[None] | None = None
    message_id = None
    started = time.monotonic()
    data_chunks = 0
    finished = False
    try:
        state, progress = await orch._begin_task(task, agent)
        if cancel_event.is_set() or task.status == "cancelled":
            outcome = await orch._finish_task(task, state, "cancelled", "")
            finished = True
            yield _terminal_chunk(outcome, data_chunks, (time.monotonic() - started) * 1000)
            return

        yield create_progress_chunk(
            0.0, message=f"Task {task.id} started on {agent}", phase="started"
        )
        status: Literal["completed", "failed", "cancelled"] = "failed"
        result = "Chat stream ended without a result"
        suggestion = ""
        details: dict[str, Any] | None = None
        if cancel_event.is_set() or task.status == "cancelled":
            status, result = "cancelled", ""
        else:
            session_id = state.session_id
            queue: asyncio.Queue[_QueueItem] = asyncio.Queue(maxsize=1)
            pump = asyncio.create_task(_pump_chat(session_id, task.description, queue))
            orch._active_runs[task.id] = pump
            while True:
                was_cancelled, item = await _get_or_cancel(queue, cancel_event)
                if was_cancelled or task.status == "cancelled":
                    status, result = "cancelled", ""
                    break
                if isinstance(item, _DoneSentinel):
                    break
                if isinstance(item, tuple):
                    _, exc = item
                    status, result = "failed", str(exc)
                    logger.warning("Task %s execution error: %s", task.id, exc)
                    break
                chunk = item
                if isinstance(chunk, ProgressChunk):
                    progress["progress_message"] = chunk.message or ""
                    yield create_progress_chunk(0.0, message=chunk.message, phase=chunk.phase)
                elif isinstance(chunk, DataChunk):
                    data_chunks += 1
                    chunk_data = chunk.data if isinstance(chunk.data, dict) else {}
                    # Separate the messages of a tool-using turn.
                    if message_id is not None and chunk_data.get("message_id") != message_id:
                        progress["partial_result"] += "\n\n"
                    message_id = chunk_data.get("message_id")
                    progress["partial_result"] += chunk_data.get("text", "")
                    yield create_data_chunk(
                        {**chunk_data, "task_id": task.id},
                        index=chunk.index,
                        is_last=chunk.is_last,
                    )
                elif isinstance(chunk, CompleteChunk):
                    if isinstance(chunk.data, dict):
                        status, result = "completed", chunk.data.get("content", "")
                elif isinstance(chunk, ErrorChunk):
                    status, result = "failed", chunk.error.message
                    if (chunk.error.details or {}).get("turn_may_be_running"):
                        # Another task on this session would run beside that turn.
                        result = f"{result}. The turn may still be running"
                        details = {"turn_may_be_running": True}
                        suggestion = restart_advice(agent)

            await stop_pump(pump)
            if status == "cancelled" and turn_may_be_running(session_id):
                details = {"turn_may_be_running": True}
                if agent not in orch._lifecycle:  # Else agent_stop is already on it.
                    suggestion = restart_advice(agent)

        outcome = await orch._finish_task(task, state, status, result, suggestion, details)
        finished = True
        yield _terminal_chunk(outcome, data_chunks, (time.monotonic() - started) * 1000)
    finally:
        # Shielded: a consumer that is cancelled again and again still frees the agent, and only
        # once the abort of its turn is answered or given up.
        await asyncio.shield(_wind_down(orch, task, state, pump, cancel_event, finished))


async def _wind_down(
    orch: AgentOrchestrator,
    task: Task,
    state: AgentState,
    pump: asyncio.Task[None] | None,
    cancel_event: asyncio.Event,
    finished: bool,
) -> None:
    """Drop what a run registered; if it did not finish, abort its turn and record a cancel."""
    if pump is not None:
        await stop_pump(pump)
    if orch._active_runs.get(task.id) is pump:
        orch._active_runs.pop(task.id, None)
    if orch._cancel_events.get(task.id) is cancel_event:
        orch._cancel_events.pop(task.id, None)
    if not finished:
        # The consumer stopped early or was cancelled.
        await orch._finish_task(task, state, "cancelled", "")


def _resolved_agent_name(resolved: CommandResult[dict[str, Any]]) -> str | StreamChunk:
    """Return the resolved agent name, or an error chunk when target resolution failed."""
    if not resolved.success:
        return _error_chunk(resolved)
    if not resolved.data or "name" not in resolved.data:
        return _error_chunk(
            error(
                "TASK_EXECUTION_ERROR",
                "Resolved execution target without an agent name",
                suggestion="Check team_status and pass an explicit agent name",
            )
        )
    return str(resolved.data["name"])


async def stream_assign(
    orch: AgentOrchestrator,
    description: str,
    agent: str = "",
    role: str = "",
    priority: int = 5,
) -> AsyncGenerator[StreamChunk, None]:
    """Assign a task and stream its execution.

    Yields a progress chunk naming the task id and agent when the task starts,
    the agent's chat progress (tools started) and reply text as data chunks
    ``{"text", "message_id", "task_id"}``, then a complete chunk with the same
    data ``task_assign`` returns (``task_id``, ``status``, ``result``, ``agent``)
    or an error chunk. Closing the stream early aborts the chat turn and marks
    the task cancelled.
    """
    # Before the target: resolving a role can start an agent.
    try:
        task = Task(description=description, priority=priority)
    except ValidationError as exc:
        if not any(problem["loc"] == ("priority",) for problem in exc.errors()):
            raise
        yield _error_chunk(
            error(
                "INVALID_PRIORITY",
                f"Priority {priority!r} is not a whole number from 1 to 10",
                suggestion="Repeat this call with a priority from 1 to 10",
                retryable=False,
            )
        )
        return

    target = _resolved_agent_name(await orch._resolve_execution_target(agent=agent, role=role))
    if not isinstance(target, str):
        yield target
        return

    orch._tasks[task.id] = task
    async with contextlib.aclosing(_run(orch, task, target)) as run:
        async for chunk in run:
            yield chunk


async def stream_resume(
    orch: AgentOrchestrator,
    task_id: str,
    agent: str = "",
    role: str = "",
) -> AsyncGenerator[StreamChunk, None]:
    """Resume a pending or assigned task and stream its execution, as ``stream_assign``."""
    task = orch._tasks.get(task_id)
    if task is None:
        yield _error_chunk(task_not_found(task_id))
        return
    if task.status not in {"pending", "assigned"}:
        yield _error_chunk(
            error(
                "TASK_NOT_RESUMABLE",
                f"Task {task_id!r} is {task.status} and cannot be resumed",
                suggestion="Resume only pending or assigned tasks",
            )
        )
        return

    target = _resolved_agent_name(await orch._resolve_execution_target(agent=agent, role=role))
    if not isinstance(target, str):
        yield target
        return

    # Target resolution may await spawning a role agent; recheck that the same task is
    # still resumable before mutating it or starting execution.
    if orch._tasks.get(task_id) is not task or task.status not in {"pending", "assigned"}:
        yield _error_chunk(
            error(
                "TASK_NOT_RESUMABLE",
                f"Task {task_id!r} is {task.status} and cannot be resumed",
                suggestion="Resume only pending or assigned tasks",
            )
        )
        return

    task.result = ""
    task.completed_at = None
    async with contextlib.aclosing(_run(orch, task, target)) as run:
        async for chunk in run:
            yield chunk


async def collect_task(stream: AsyncGenerator[StreamChunk, None]) -> CommandResult[dict[str, Any]]:
    """Collect a task stream into the CommandResult the non-streaming commands return."""
    async with contextlib.aclosing(stream) as chunks:
        async for chunk in chunks:
            if isinstance(chunk, ErrorChunk):
                err = chunk.error
                return error(
                    err.code,
                    err.message,
                    suggestion=err.suggestion,
                    retryable=err.retryable,
                    details=err.details,
                )
            if isinstance(chunk, CompleteChunk):
                data = chunk.data if isinstance(chunk.data, dict) else {}
                return success(data=data, reasoning=chunk.reasoning)
    return error(
        "TASK_EXECUTION_ERROR",
        "Task stream ended without a result",
        suggestion="Check task_status, then assign the task again",
    )
