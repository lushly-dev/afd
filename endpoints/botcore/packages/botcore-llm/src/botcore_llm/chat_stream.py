"""Streaming chat — ``llm_chat_stream`` yields a chat turn as afd stream chunks.

Not registered as a command: registered commands are bridged into Copilot tools,
which must return a single CommandResult. ``llm_chat`` collects this stream.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncGenerator
from typing import Any

import anyio
from afd import CommandResult, error, success
from afd.core.errors import CommandError
from afd.core.streaming import (
    CompleteChunk,
    ErrorChunk,
    StreamChunk,
    create_complete_chunk,
    create_data_chunk,
    create_error_chunk,
    create_progress_chunk,
)

from .session import SessionEntry, get_session_registry

logger = logging.getLogger(__name__)

_MESSAGE_DELTA = "assistant.message_delta"
_TOOL_START = "tool.execution_start"
# The SDK waits for the abort's answer without a limit; a stuck runtime may never send one.
_ABORT_TIMEOUT = 5.0


def _event_type(event: Any) -> str:
    kind = getattr(event, "type", "")
    return getattr(kind, "value", kind)


def _is_root_turn_event(event: Any) -> bool:
    """True for events from the main agent, not a sub-agent or a nested tool call."""
    data = getattr(event, "data", None)
    return not getattr(event, "agent_id", None) and not getattr(data, "parent_tool_call_id", None)


def _error_chunk(
    code: str,
    message: str,
    suggestion: str,
    chunks_before_error: int = 0,
    details: dict[str, Any] | None = None,
):
    return create_error_chunk(
        CommandError(code=code, message=message, suggestion=suggestion, details=details),
        chunks_before_error=chunks_before_error,
    )


async def _abort_turn(entry: SessionEntry) -> bool:
    """Abort the session's running turn; False if the runtime did not answer the abort.

    The session's entry remembers an unanswered abort, for a caller whose stream has closed.
    """
    try:
        await asyncio.wait_for(entry.session.abort(), _ABORT_TIMEOUT)
    except Exception:
        logger.warning("Failed to abort chat turn in session %s", entry.session.session_id)
        entry.turn_may_be_running = True
        return False
    return True


async def _stop_turn(entry: SessionEntry, turn: asyncio.Task[Any]) -> None:
    """Cancel a turn nobody waits for any more and abort it, whatever cancels come meanwhile.

    An MCP server repeats its cancel at every await until the call ends; the shield holds that
    back. A plain second cancel passes the shield, so the abort runs in a task of its own. Such
    a cancel is raised once the abort is answered or given up.
    """

    async def stop() -> None:
        await asyncio.wait({turn}, timeout=_ABORT_TIMEOUT)
        if turn.done() and not turn.cancelled():
            turn.exception()  # Read, so that asyncio does not log it as never retrieved.
        await _abort_turn(entry)

    turn.cancel()  # Before the first await, so that a turn not yet started never is.
    stopping = asyncio.create_task(stop())
    cancelled: asyncio.CancelledError | None = None
    with anyio.CancelScope(shield=True):
        while not stopping.done():
            try:
                await asyncio.wait({stopping})
            except asyncio.CancelledError as exc:
                cancelled = exc
        if stopping.cancelled():  # The event loop is shutting down and cancelled every task.
            await stop()
    if cancelled is not None:
        raise cancelled


async def llm_chat_stream(
    session_id: str,
    message: str,
    attachments: list[dict] | None = None,
    timeout: float | None = None,
) -> AsyncGenerator[StreamChunk, None]:
    """Send a message to an active LLM session and stream the reply.

    Yields a progress chunk when the message is sent and for each tool the
    assistant starts, a data chunk ``{"text": ..., "message_id": ...}`` for each
    piece of the reply, then a complete chunk with ``session_id``, ``message_id``
    and ``content``, or an error chunk.

    A turn that uses tools can contain several assistant messages; the data
    chunks stream all of them, and ``content`` is the final one. Joining the text
    of the data chunks whose ``message_id`` matches the complete chunk's gives
    ``content``.

    Closing the generator early, cancelling its consumer or reaching ``timeout``
    aborts whatever turn the session is running, and waits a few seconds at most for the
    runtime to answer; a cancellation then goes on as usual. When the runtime does not answer that
    abort after a timeout, the error's ``details`` hold ``turn_may_be_running: True``.
    Without ``timeout``, the Copilot SDK's default of 60 seconds applies.
    """
    entry = get_session_registry().get(session_id)
    if entry is None:
        yield _error_chunk(
            "SESSION_NOT_FOUND",
            f"No session with id {session_id!r}",
            "Use llm_session_list to see active sessions",
        )
        return

    session = entry.session
    send_options: dict[str, Any] = {}
    if attachments:
        send_options["attachments"] = attachments
    # The SDK default (60s) applies when no timeout is given; it rejects None.
    if timeout is not None:
        send_options["timeout"] = timeout

    started = time.monotonic()
    loop = asyncio.get_running_loop()
    events: asyncio.Queue[Any] = asyncio.Queue()

    def on_event(event: Any) -> None:
        # The SDK may dispatch from another thread; hand events to this loop.
        if _event_type(event) in (_MESSAGE_DELTA, _TOOL_START) and _is_root_turn_event(event):
            loop.call_soon_threadsafe(events.put_nowait, event)

    # Whether the runtime answered the abort, once a timeout has caused one.
    abort_answered: bool | None = None

    async def run_turn() -> Any:
        nonlocal abort_answered
        try:
            return await session.send_and_wait(message, **send_options)
        except TimeoutError:
            # The SDK only stops waiting. Abort here, not when the consumer next reads the
            # stream, and before the failure is reported, so a retry does not run beside it.
            abort_answered = await _abort_turn(entry)
            raise

    unsubscribe = session.on(on_event)
    turn = asyncio.create_task(run_turn())
    next_event: asyncio.Future[Any] | None = None
    # Text streamed so far for each assistant message in the turn.
    streamed: dict[str, str] = {}
    # Hold back one piece so the last data chunk can be marked is_last.
    pending: dict[str, str] | None = None
    index = 0
    try:
        yield create_progress_chunk(0.0, message="Message sent", phase="send")
        while True:
            next_event = asyncio.ensure_future(events.get())
            await asyncio.wait({next_event, turn}, return_when=asyncio.FIRST_COMPLETED)
            if not next_event.done():
                next_event.cancel()
                # Give events handed over from another thread as the turn ended one
                # more loop iteration to land before deciding the stream is done.
                await asyncio.sleep(0)
                if events.empty():
                    break
                continue
            event = next_event.result()
            if _event_type(event) == _TOOL_START:
                tool = getattr(event.data, "tool_name", None) or "tool"
                yield create_progress_chunk(0.0, message=f"Running {tool}", phase="tool")
                continue
            text = getattr(event.data, "delta_content", "") or ""
            if not text:
                continue
            delta_id = getattr(event.data, "message_id", "") or ""
            streamed[delta_id] = streamed.get(delta_id, "") + text
            if pending is not None:
                yield create_data_chunk(pending, index=index, is_last=False)
                index += 1
            pending = {"text": text, "message_id": delta_id}

        try:
            final = turn.result()
        except Exception as exc:
            if abort_answered is None:
                suggestion = "The session may have been destroyed"
            elif abort_answered:
                suggestion = "The turn was told to stop; retry with a longer timeout"
            else:
                suggestion = "The turn may still be running; use llm_session_create to retry"
            if pending is not None:
                yield create_data_chunk(pending, index=index, is_last=True)
                index += 1
            yield _error_chunk(
                "CHAT_ERROR",
                f"Failed to send message: {exc}",
                suggestion,
                chunks_before_error=index,
                details={"turn_may_be_running": True} if abort_answered is False else None,
            )
            return

        message_id = pending["message_id"] if pending is not None else ""
        content = streamed.get(message_id, "")
        if final is not None and hasattr(final, "data"):
            message_id = getattr(final.data, "message_id", "") or message_id
            content = getattr(final.data, "content", "") or streamed.get(message_id, "")
        # The final message is authoritative; send whatever its deltas did not cover.
        covered = streamed.get(message_id, "")
        if content.startswith(covered) and len(content) > len(covered):
            if pending is not None:
                yield create_data_chunk(pending, index=index, is_last=False)
                index += 1
            pending = {"text": content[len(covered) :], "message_id": message_id}
        if pending is not None:
            yield create_data_chunk(pending, index=index, is_last=True)
            index += 1

        yield create_complete_chunk(
            total_chunks=index,
            total_duration_ms=(time.monotonic() - started) * 1000,
            data={"session_id": session_id, "message_id": message_id, "content": content},
            reasoning="Chat response received",
        )
    finally:
        unsubscribe()
        if next_event is not None and not next_event.done():
            next_event.cancel()
        if not turn.done():
            # The consumer stopped early or was cancelled.
            await _stop_turn(entry, turn)


def chat_result(chunk: StreamChunk) -> CommandResult[dict[str, Any]] | None:
    """Convert a terminal ``llm_chat_stream`` chunk into a CommandResult.

    Returns None for progress and data chunks.
    """
    if isinstance(chunk, ErrorChunk):
        err = chunk.error
        return error(err.code, err.message, suggestion=err.suggestion, details=err.details)
    if isinstance(chunk, CompleteChunk):
        data = chunk.data if isinstance(chunk.data, dict) else {}
        return success(data=data, reasoning=chunk.reasoning)
    return None
