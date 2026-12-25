"""An agent whose LLM runtime stops answering can be stopped, and its task says so."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from afd import success
from afd.testing import assert_error, assert_success
from botcore_llm import chat_stream
from botcore_llm import commands as llm_commands
from botcore_llm.commands import llm_session_list
from botcore_llm.session import get_session_registry

SESSION_ID = "runtime"


async def _never() -> None:
    await asyncio.Event().wait()


async def _answers() -> None:
    return None


async def _times_out(_message: str):
    raise TimeoutError("Timeout after 60s")


@pytest.fixture()
async def start(orchestrator, monkeypatch):
    """Start an agent on a made-up session; only the runtime itself is faked."""
    monkeypatch.setattr(chat_stream, "_ABORT_TIMEOUT", 0.01)
    monkeypatch.setattr(llm_commands, "_CLOSE_TIMEOUT", 0.01, raising=False)

    async def create(**_kwargs):
        return success(data={"session_id": SESSION_ID})

    async def _start(*, abort=_answers, disconnect=_answers):
        session = SimpleNamespace(
            session_id=SESSION_ID,
            on=lambda _handler: lambda: None,
            send_and_wait=_times_out,
            abort=abort,
            disconnect=disconnect,
        )
        get_session_registry().register(SESSION_ID, session)
        await orchestrator.create_agent("researcher")
        assert_success(await orchestrator.start_agent("researcher"))
        return orchestrator

    with patch("botcore_agents.orchestrator.llm_session_create", create):
        yield _start
    get_session_registry().remove(SESSION_ID)


# The limits of 2 seconds below only end a hang; a pass never reaches them.


async def test_agent_stop_finishes_when_the_disconnect_is_never_answered(start) -> None:
    orch = await start(disconnect=_never)
    result = await asyncio.wait_for(orch.stop_agent("researcher"), 2)

    assert_success(result)
    assert orch.get_agent_status("researcher").data["status"] == "stopped"
    assert (await llm_session_list()).data == []
    assert [w.code for w in result.warnings or []] == ["DISCONNECT_UNCONFIRMED"]
    assert "did not confirm the disconnect" in result.reasoning


async def test_a_timed_out_task_says_when_its_turn_may_still_run(start) -> None:
    orch = await start(abort=_never)
    result = await asyncio.wait_for(orch.assign_task("Work", agent="researcher"), 2)

    assert_error(result, "TASK_EXECUTION_ERROR")
    assert "turn may still be running" in result.error.message
    assert result.error.details == {"turn_may_be_running": True}
    assert "'researcher' with agent_stop" in result.error.suggestion
    assert "agent_start" in result.error.suggestion
    assert "assign the task again" not in result.error.suggestion
    (task,) = orch.tasks.values()
    assert "turn may still be running" in orch.get_task(task.id).data["result"]


async def test_a_timed_out_task_whose_turn_was_aborted_keeps_its_advice(start) -> None:
    orch = await start()
    result = await orch.assign_task("Work", agent="researcher")

    assert_error(result, "TASK_EXECUTION_ERROR")
    assert "may still be running" not in result.error.message
    assert result.error.details is None
    assert result.error.suggestion == (
        "Check the agent with agent_status, then assign the task again"
    )
