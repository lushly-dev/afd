"""A cancelled llm_chat stops its turn before the cancellation goes on."""

from __future__ import annotations

import asyncio
import contextlib

import anyio
import pytest

from botcore_llm import chat_stream
from botcore_llm.commands import llm_chat
from botcore_llm.session import get_session_registry


class Runtime:
    """A runtime whose turn runs until an abort reaches it, and which answers when told to."""

    session_id = "cancelled"

    def __init__(self) -> None:
        self.sent = 0
        self.turn_running = asyncio.Event()
        self.aborts = 0
        self.abort_arrived = asyncio.Event()
        self.answer = asyncio.Event()
        self.answered = False

    def on(self, _handler):
        return lambda: None

    async def send_and_wait(self, _message: str) -> None:
        self.sent += 1
        self.turn_running.set()
        await asyncio.Event().wait()

    async def abort(self) -> None:
        self.aborts += 1
        await asyncio.sleep(0)  # The SDK writes the request in a thread, then awaits the answer.
        self.abort_arrived.set()
        await self.answer.wait()
        self.answered = True


@pytest.fixture()
def runtime():
    fake = Runtime()
    get_session_registry().register(fake.session_id, fake, model="test")
    yield fake
    get_session_registry().remove(fake.session_id)


def _marked(runtime: Runtime) -> bool:
    return get_session_registry().get(runtime.session_id).turn_may_be_running


@pytest.fixture()
def mcp_call(runtime):
    """Run llm_chat through Botcore's MCP server; gives how the call ended on the server."""
    from botcore.server import create_mcp_server

    ended: list[str] = []
    over = asyncio.Event()

    async def chat(session_id: str) -> object:
        try:
            result = await llm_chat(session_id, "hi")
            ended.append("returned")
            return result
        except asyncio.CancelledError:
            ended.append("cancelled")
            raise
        finally:
            over.set()

    with pytest.warns(DeprecationWarning):
        server = create_mcp_server("test", extra_commands=[chat])

    @contextlib.asynccontextmanager
    async def cancelled_call():
        """The client cancels its request once the turn runs."""
        from mcp import Client

        code = f"return await chat({runtime.session_id!r})"
        async with Client(server, mode="legacy") as client:  # Cancels with a notification.
            async with anyio.create_task_group() as calls:
                calls.start_soon(client.call_tool, "test-run", {"code": code})
                await asyncio.wait_for(runtime.turn_running.wait(), 5)
                calls.cancel_scope.cancel()
            yield ended, over

    return cancelled_call


async def test_a_cancel_from_an_mcp_client_stops_the_turn(runtime, mcp_call) -> None:
    async with mcp_call() as (ended, over):
        await asyncio.wait_for(runtime.abort_arrived.wait(), 2)
        await asyncio.sleep(0.02)
        assert ended == [], "the call ended before the runtime answered the abort"
        runtime.answer.set()
        await asyncio.wait_for(over.wait(), 2)

    assert ended == ["cancelled"]
    assert (runtime.aborts, runtime.answered) == (1, True)
    assert not _marked(runtime)


async def test_an_abort_the_runtime_never_answers_marks_the_session(
    runtime, mcp_call, monkeypatch
) -> None:
    monkeypatch.setattr(chat_stream, "_ABORT_TIMEOUT", 0.05)
    async with mcp_call() as (ended, over):
        await asyncio.wait_for(over.wait(), 2)

    assert ended == ["cancelled"]
    assert _marked(runtime)


async def test_a_second_cancel_does_not_cut_the_abort_short(runtime) -> None:
    call = asyncio.create_task(llm_chat(runtime.session_id, "hi"))
    await runtime.turn_running.wait()
    call.cancel()
    await asyncio.wait_for(runtime.abort_arrived.wait(), 2)
    call.cancel()
    await asyncio.sleep(0.02)
    assert not call.done(), "the call ended before the runtime answered the abort"
    runtime.answer.set()
    with pytest.raises(asyncio.CancelledError):
        await call

    assert (runtime.aborts, runtime.answered) == (1, True)
    assert not _marked(runtime)


async def test_a_cancel_while_an_early_close_aborts_is_not_swallowed(runtime) -> None:
    stream = chat_stream.llm_chat_stream(runtime.session_id, "hi")
    await anext(stream)
    closing = asyncio.create_task(stream.aclose())
    await asyncio.wait_for(runtime.abort_arrived.wait(), 2)
    closing.cancel()
    await asyncio.sleep(0.02)
    assert not closing.done(), "the close ended before the runtime answered the abort"
    runtime.answer.set()
    with pytest.raises(asyncio.CancelledError):
        await closing

    assert runtime.answered


async def test_a_stream_closed_before_its_turn_starts_sends_no_message(runtime) -> None:
    runtime.answer.set()
    stream = chat_stream.llm_chat_stream(runtime.session_id, "hi")
    await anext(stream)
    await stream.aclose()

    assert (runtime.sent, runtime.aborts) == (0, 1)


@pytest.mark.parametrize("steps", range(5))
def test_a_loop_that_shuts_down_during_a_cancel_still_aborts(runtime, steps) -> None:
    """``asyncio.run`` cancels every task, the abort's own included, once its main one ends."""

    async def main() -> None:
        call = asyncio.create_task(llm_chat(runtime.session_id, "hi"))
        await runtime.turn_running.wait()
        runtime.answer.set()
        call.cancel()
        for _ in range(steps):  # Reach each step of the cancel.
            await asyncio.sleep(0)

    asyncio.run(main())
    assert runtime.answered
