"""Two sessions opened at once share one Copilot client."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest

from botcore_llm.client import CopilotClientManager
from botcore_llm.config import LlmConfig


class FakeClient:
    """Counts the runtimes started and stopped; starting one takes a turn of the loop."""

    running: list[FakeClient] = []

    def __init__(self, **_kwargs: object) -> None:
        pass

    async def start(self) -> None:
        await asyncio.sleep(0)
        FakeClient.running.append(self)

    async def stop(self) -> None:
        FakeClient.running.remove(self)


@pytest.fixture(autouse=True)
def fresh_client():
    CopilotClientManager._instance = None
    FakeClient.running = []
    with patch("botcore_llm.client.CopilotClient", FakeClient):
        yield
    CopilotClientManager._instance = None


async def test_calls_made_one_after_another_leave_nothing_running_after_shutdown() -> None:
    await CopilotClientManager.get_client(LlmConfig())
    await CopilotClientManager.get_client(LlmConfig())

    await CopilotClientManager.shutdown()

    assert len(FakeClient.running) == 0


async def test_calls_made_at_the_same_time_leave_nothing_running_after_shutdown() -> None:
    await asyncio.gather(
        CopilotClientManager.get_client(LlmConfig()),
        CopilotClientManager.get_client(LlmConfig()),
    )

    await CopilotClientManager.shutdown()

    assert len(FakeClient.running) == 0, "a Copilot runtime is still running after shutdown"


async def test_shutdown_during_the_first_start_stops_that_client() -> None:
    await asyncio.gather(
        CopilotClientManager.get_client(LlmConfig()),
        CopilotClientManager.shutdown(),
    )

    assert len(FakeClient.running) == 0


def test_calls_made_at_the_same_time_work_again_on_a_later_event_loop() -> None:
    async def open_two_then_shut_down() -> None:
        first, second = await asyncio.gather(
            CopilotClientManager.get_client(LlmConfig()),
            CopilotClientManager.get_client(LlmConfig()),
        )
        assert first is second
        await CopilotClientManager.shutdown()

    asyncio.run(open_two_then_shut_down())
    asyncio.run(open_two_then_shut_down())

    assert len(FakeClient.running) == 0
