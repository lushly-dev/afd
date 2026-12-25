"""Two starts of one agent at the same time open one LLM session."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest
from afd import error, success

from botcore_agents.config import AgentConfig, AgentsPluginConfig
from botcore_agents.orchestrator import AgentOrchestrator


class FakeSessions:
    """Session commands that take a turn of the event loop, as the real ones do."""

    def __init__(self) -> None:
        self.open: list[str] = []
        self.created = 0

    async def create(self, **_kwargs):
        self.created += 1
        session_id = f"session-{self.created}"
        await asyncio.sleep(0)
        self.open.append(session_id)
        return success(data={"session_id": session_id})

    async def destroy(self, session_id: str):
        self.open.remove(session_id)
        return success(data={"session_id": session_id, "status": "destroyed"})


async def start_then_stop(*, together: bool) -> tuple[list[bool], list[str]]:
    """Start one agent twice, stop it, and return the start results and the sessions left open."""
    sessions = FakeSessions()
    orch = AgentOrchestrator(
        AgentsPluginConfig(agents={"coder": AgentConfig(name="coder", model="test-model")})
    )
    with (
        patch("botcore_agents.orchestrator.llm_session_create", sessions.create),
        patch("botcore_agents.orchestrator.llm_session_destroy", sessions.destroy),
    ):
        await orch.create_agent("coder")
        if together:
            starts = await asyncio.gather(orch.start_agent("coder"), orch.start_agent("coder"))
        else:
            starts = [await orch.start_agent("coder"), await orch.start_agent("coder")]
        stopped = await orch.stop_agent("coder")
        assert stopped.success
    assert all(r.error.code == "AGENT_ALREADY_STARTED" for r in starts if not r.success)
    return sorted(result.success for result in starts), sessions.open


async def test_a_second_start_after_the_first_is_refused():
    assert await start_then_stop(together=False) == ([False, True], [])


async def test_two_starts_at_once_leave_no_session_open_after_stop():
    started, left_open = await start_then_stop(together=True)
    assert left_open == [], f"sessions left open after agent_stop: {left_open}"
    assert started == [False, True]


async def test_an_agent_is_not_deleted_while_it_starts():
    sessions = FakeSessions()
    orch = AgentOrchestrator(
        AgentsPluginConfig(agents={"coder": AgentConfig(name="coder", model="test-model")})
    )
    with (
        patch("botcore_agents.orchestrator.llm_session_create", sessions.create),
        patch("botcore_agents.orchestrator.llm_session_destroy", sessions.destroy),
    ):
        await orch.create_agent("coder")
        started, deleted = await asyncio.gather(
            orch.start_agent("coder"), orch.delete_agent("coder")
        )
        assert started.success
        assert not deleted.success
        assert deleted.error.code == "AGENT_MUST_BE_STOPPED"
        assert (await orch.stop_agent("coder")).success
        assert (await orch.delete_agent("coder")).success
    assert sessions.open == []


async def test_an_agent_can_start_again_after_its_session_fails_to_open():
    sessions = FakeSessions()
    orch = AgentOrchestrator(
        AgentsPluginConfig(agents={"coder": AgentConfig(name="coder", model="test-model")})
    )

    async def fail(**_kwargs):
        return error("SESSION_ERROR", "no session")

    async def cancelled(**_kwargs):
        raise asyncio.CancelledError

    await orch.create_agent("coder")
    with patch("botcore_agents.orchestrator.llm_session_create", fail):
        assert not (await orch.start_agent("coder")).success
    with (
        patch("botcore_agents.orchestrator.llm_session_create", cancelled),
        pytest.raises(asyncio.CancelledError),
    ):
        await orch.start_agent("coder")
    with patch("botcore_agents.orchestrator.llm_session_create", sessions.create):
        assert (await orch.start_agent("coder")).success
