"""A chat turn that times out does not run on into the next one."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from botcore_llm.commands import llm_chat
from botcore_llm.session import get_session_registry


class SlowFirstTurn:
    """A session whose first turn outlives its timeout, as the SDK documents it may.

    ``send_and_wait``'s timeout "controls how long to wait; does not abort in-flight agent
    work", so the turn runs until it finishes or ``abort`` is called.
    """

    session_id = "slow"

    def __init__(self) -> None:
        self.work: asyncio.Task[None] | None = None
        self.finished = False

    def on(self, _handler):
        return lambda: None

    async def send_and_wait(self, message: str, timeout: float = 60.0):
        self.work = asyncio.create_task(self._work())
        await asyncio.wait_for(asyncio.shield(self.work), timeout)
        return SimpleNamespace(data=SimpleNamespace(content="done", message_id="m"))

    async def _work(self) -> None:
        await asyncio.sleep(0.2)
        self.finished = True

    async def abort(self) -> None:
        assert self.work is not None
        self.work.cancel()


@pytest.fixture()
def session():
    fake = SlowFirstTurn()
    get_session_registry().register(fake.session_id, fake, model="test")
    yield fake
    get_session_registry().remove(fake.session_id)


async def test_a_cancelled_chat_stops_the_turn(session) -> None:
    call = asyncio.create_task(llm_chat(session.session_id, "hi"))
    await asyncio.sleep(0.05)
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call
    await asyncio.sleep(0.3)
    assert session.finished is False


async def test_a_chat_that_times_out_stops_the_turn(session) -> None:
    result = await llm_chat(session.session_id, "hi", timeout=0.05)
    assert result.success is False
    await asyncio.sleep(0.3)
    assert session.finished is False, "the turn ran on after llm_chat reported a failure"
