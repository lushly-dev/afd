"""An agent whose LLM runtime stops answering can be started, stopped and its task cancelled.

Each command ends and says what the runtime did not confirm.
"""

from __future__ import annotations

import asyncio
import itertools
from types import SimpleNamespace

import anyio
import pytest
from afd import success
from afd.testing import assert_error, assert_success
from botcore_llm import chat_stream
from botcore_llm import commands as llm_commands
from botcore_llm.commands import llm_session_list
from botcore_llm.session import get_session_registry

from botcore_agents import orchestrator as orchestrator_mod


async def _never() -> None:
    await asyncio.Event().wait()


async def _answers() -> None:
    return None


async def _times_out(_message: str):
    raise TimeoutError("Timeout after 60s")


async def _until(condition) -> None:
    """Let the other tasks run until *condition* holds; the limit only ends a hang."""
    async with asyncio.timeout(2):
        while not condition():
            await asyncio.sleep(0)


def _forget_sessions() -> None:
    for session in get_session_registry().list_all():
        get_session_registry().remove(session["session_id"])


@pytest.fixture()
async def start(orchestrator, monkeypatch):
    """Start an agent on a made-up session; only the runtime itself is faked."""
    monkeypatch.setattr(chat_stream, "_ABORT_TIMEOUT", 0.01)
    monkeypatch.setattr(llm_commands, "_CLOSE_TIMEOUT", 0.01, raising=False)
    numbers = itertools.count(1)

    async def _start(*, abort=_answers, disconnect=_answers, send=_times_out):
        async def create(**_kwargs):
            session_id = f"runtime-{next(numbers)}"
            session = SimpleNamespace(
                session_id=session_id,
                on=lambda _handler: lambda: None,
                send_and_wait=send,
                abort=abort,
                disconnect=disconnect,
            )
            get_session_registry().register(session_id, session)
            return success(data={"session_id": session_id})

        monkeypatch.setattr(orchestrator_mod, "llm_session_create", create)
        await orchestrator.create_agent("researcher")
        assert_success(await orchestrator.start_agent("researcher"))
        return orchestrator

    yield _start
    _forget_sessions()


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
    # The agent holds to that advice.
    refused = await orch._resolve_execution_target(agent="researcher", role="")
    assert_error(refused, "AGENT_RESTART_NEEDED")


async def test_a_timed_out_task_whose_turn_was_aborted_keeps_its_advice(start) -> None:
    orch = await start()
    result = await orch.assign_task("Work", agent="researcher")

    assert_error(result, "TASK_EXECUTION_ERROR")
    assert "may still be running" not in result.error.message
    assert result.error.details is None
    assert result.error.suggestion == (
        "Check the agent with agent_status, then assign the task again"
    )


class Turn:
    """A turn that runs until the test ends, in a session that answers the abort as told."""

    def __init__(self, abort) -> None:
        self.running = asyncio.Event()
        self._abort = abort

    async def send(self, _message: str) -> None:
        self.running.set()
        await _never()

    async def abort(self) -> None:
        await self._abort()


async def _answers_later() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


async def _running_task(start, turn: Turn, disconnect=_answers):
    """Start an agent and a task on it; return both once the turn runs."""
    orch = await start(abort=turn.abort, send=turn.send, disconnect=disconnect)
    assigning = asyncio.create_task(orch.assign_task("Work", agent="researcher"))
    await asyncio.wait_for(turn.running.wait(), 2)
    (task_id,) = orch.tasks
    return orch, assigning, task_id


async def test_a_cancel_warns_when_the_runtime_did_not_confirm_the_stop(start) -> None:
    orch, assigning, task_id = await _running_task(start, Turn(_never))
    cancelled = await asyncio.wait_for(orch.cancel_task(task_id), 2)
    assigned = await asyncio.wait_for(assigning, 2)

    assert assert_success(cancelled)["status"] == "cancelled"
    assert [w.code for w in cancelled.warnings or []] == ["TURN_STOP_UNCONFIRMED"]
    assert "may still be running" in cancelled.reasoning
    assert_error(assigned, "TASK_CANCELLED")
    assert "may still be running" in assigned.error.message
    assert assigned.error.details == {"turn_may_be_running": True}
    for advice in (cancelled.warnings[0].message, assigned.error.suggestion):
        assert "'researcher' with agent_stop" in advice
        assert "agent_start" in advice
    assert "Assign the task again" not in assigned.error.suggestion


@pytest.fixture()
async def stopping(start, monkeypatch):
    """An agent whose stop aborted a turn without an answer and now waits for the disconnect."""
    closing, close_it = asyncio.Event(), asyncio.Event()

    async def disconnect() -> None:
        closing.set()
        await close_it.wait()

    orch, assigning, _ = await _running_task(start, Turn(_never), disconnect=disconnect)
    monkeypatch.setattr(llm_commands, "_CLOSE_TIMEOUT", 2)
    stop = asyncio.create_task(orch.stop_agent("researcher"))
    await asyncio.wait_for(closing.wait(), 2)
    yield orch, assigning
    close_it.set()
    assert_success(await stop)


async def test_a_task_that_a_stop_cancels_does_not_advise_another_stop(stopping) -> None:
    _, assigning = stopping
    assigned = await asyncio.wait_for(assigning, 2)

    assert_error(assigned, "TASK_CANCELLED")
    assert assigned.error.suggestion == "Assign the task again with task_assign"
    assert assigned.error.details == {"turn_may_be_running": True}


async def test_a_role_with_a_full_pool_waits_for_an_agent_that_is_stopping(
    stopping, monkeypatch
) -> None:
    orch, assigning = stopping
    monkeypatch.setattr(orch.config, "max_agents", 1)
    refused = await orch._resolve_execution_target(agent="", role="researcher")
    await asyncio.wait_for(assigning, 2)

    assert_error(refused, "AGENT_STOPPING")


async def test_an_agent_whose_turn_may_run_takes_no_task_until_it_is_restarted(
    start, monkeypatch
) -> None:
    orch, assigning, task_id = await _running_task(start, Turn(_never))
    await asyncio.wait_for(orch.cancel_task(task_id), 2)
    await asyncio.wait_for(assigning, 2)

    refused = await asyncio.wait_for(orch.assign_task("More", agent="researcher"), 2)
    assert_error(refused, "AGENT_RESTART_NEEDED")
    assert "'researcher' with agent_stop" in refused.error.suggestion
    assert len(orch.tasks) == 1
    # A role goes to another instance.
    resolved = await orch._resolve_execution_target(agent="", role="researcher")
    assert assert_success(resolved)["name"] == "researcher-1"
    assert_success(await orch.stop_agent("researcher-1"))
    assert_success(await orch.delete_agent("researcher-1"))
    # With no room for another, the error names the agent to restart.
    monkeypatch.setattr(orch.config, "max_agents", 1)
    full = await orch._resolve_execution_target(agent="", role="researcher")
    assert_error(full, "AGENT_RESTART_NEEDED")
    assert "'researcher' with agent_stop" in full.error.suggestion

    # The suggestion works.
    assert_success(await orch.stop_agent("researcher"))
    assert_success(await orch.start_agent("researcher"))
    assert_success(await orch._resolve_execution_target(agent="researcher", role=""))


@pytest.mark.parametrize("abort", [_answers, _answers_later])
async def test_a_confirmed_cancel_reads_as_before_and_frees_the_agent(start, abort) -> None:
    orch, assigning, task_id = await _running_task(start, Turn(abort))
    cancelled = await asyncio.wait_for(orch.cancel_task(task_id), 2)
    assigned = await asyncio.wait_for(assigning, 2)

    assert_success(cancelled)
    assert not cancelled.warnings
    assert cancelled.reasoning == f"Task {task_id} cancelled"
    assert_error(assigned, "TASK_CANCELLED")
    assert assigned.error.suggestion == "Assign the task again with task_assign"
    assert assigned.error.details is None
    assert_success(await orch._resolve_execution_target(agent="researcher", role=""))


async def test_an_assign_its_caller_cancels_holds_the_agent_until_the_abort_ends(start) -> None:
    turn = Turn(_never)
    orch = await start(abort=turn.abort, send=turn.send)
    async with anyio.create_task_group() as calls:  # Cancels as an MCP server does.
        calls.start_soon(orch.assign_task, "Work", "researcher")
        await turn.running.wait()
        calls.cancel_scope.cancel()

    state = orch._agents["researcher"]
    held = list(state.active_tasks)
    await _until(lambda: not state.active_tasks)
    after = await orch._resolve_execution_target(agent="researcher", role="")

    assert held == list(orch.tasks)
    assert_error(after, "AGENT_RESTART_NEEDED")


class Runtime:
    """An LLM runtime whose answers the test controls; the session commands are the real ones."""

    def __init__(self) -> None:
        self.connect = _answers
        self.open = _answers
        self.disconnect = _answers
        self.disconnected: list[str] = []
        self.opened = 0

    async def get_client(self, _config):
        await self.connect()
        return SimpleNamespace(create_session=self._create_session)

    async def _create_session(self, **_config):
        await self.open()
        self.opened += 1
        session_id = f"opened-{self.opened}"

        async def disconnect() -> None:
            await self.disconnect()
            self.disconnected.append(session_id)

        return SimpleNamespace(session_id=session_id, disconnect=disconnect)


@pytest.fixture()
async def runtime(orchestrator, monkeypatch):
    fake = Runtime()
    monkeypatch.setattr(orchestrator_mod, "_START_TIMEOUT", 0.01, raising=False)
    monkeypatch.setattr(llm_commands, "_CLOSE_TIMEOUT", 0.01)
    monkeypatch.setattr(llm_commands.CopilotClientManager, "get_client", fake.get_client)
    await orchestrator.create_agent("researcher")
    yield fake
    _forget_sessions()


@pytest.mark.parametrize("stuck", ["connect", "open"])
async def test_agent_start_gives_up_on_a_runtime_that_never_answers(
    orchestrator, runtime, stuck
) -> None:
    setattr(runtime, stuck, _never)
    result = await asyncio.wait_for(orchestrator.start_agent("researcher"), 2)

    assert_error(result, "AGENT_START_TIMEOUT")
    assert "Repeat this call" in result.error.suggestion
    assert "restart the process" in result.error.suggestion
    assert orchestrator.get_agent_status("researcher").data["status"] == "stopped"

    # The suggestion works, and so does a delete.
    setattr(runtime, stuck, _answers)
    started = await orchestrator.start_agent("researcher")
    session_id = assert_success(started)["session_id"]
    assert not started.warnings
    assert started.reasoning == f"Agent 'researcher' started with session {session_id}"
    assert_success(await orchestrator.stop_agent("researcher"))
    setattr(runtime, stuck, _never)
    await asyncio.wait_for(orchestrator.start_agent("researcher"), 2)
    assert_success(await orchestrator.delete_agent("researcher"))


async def _start_then_open_late(orchestrator, runtime) -> None:
    answer = asyncio.Event()
    runtime.open = answer.wait
    result = await asyncio.wait_for(orchestrator.start_agent("researcher"), 2)
    assert_error(result, "AGENT_START_TIMEOUT")
    assert runtime.opened == 0
    answer.set()
    await _until(lambda: runtime.opened == 1)


async def test_a_session_that_opens_after_the_limit_is_closed(orchestrator, runtime) -> None:
    listed_while_closing = []

    async def disconnect() -> None:
        listed_while_closing.append(get_session_registry().list_all())

    runtime.disconnect = disconnect
    await _start_then_open_late(orchestrator, runtime)
    await _until(lambda: runtime.disconnected)

    assert runtime.disconnected == ["opened-1"]
    assert listed_while_closing == [[]]
    assert get_session_registry().list_all() == []
    assert orchestrator.get_agent_status("researcher").data["status"] == "stopped"


@pytest.mark.parametrize("ticks", range(6))
async def test_a_start_cancelled_as_its_session_opens_keeps_no_session(
    orchestrator, runtime, monkeypatch, ticks
) -> None:
    monkeypatch.setattr(orchestrator_mod, "_START_TIMEOUT", 2)
    opening, answer = asyncio.Event(), asyncio.Event()

    async def open_session() -> None:
        opening.set()
        await answer.wait()

    runtime.open = open_session
    starting = asyncio.create_task(orchestrator.start_agent("researcher"))
    await opening.wait()
    answer.set()
    for _ in range(ticks):
        await asyncio.sleep(0)

    if starting.cancel():  # Too late once the start is done. Python 3.11's wait_for dropped it.
        with pytest.raises(asyncio.CancelledError):
            await starting
        await _until(lambda: runtime.disconnected == ["opened-1"])
        assert get_session_registry().list_all() == []
    else:
        assert_success(starting.result())


async def test_a_late_session_that_cannot_be_closed_is_listed(orchestrator, runtime) -> None:
    runtime.disconnect = _never
    await _start_then_open_late(orchestrator, runtime)
    await _until(lambda: any(s.get("close_unconfirmed") for s in get_session_registry().list_all()))

    (listed,) = (await llm_session_list()).data
    assert (listed["session_id"], listed["agent_name"]) == ("opened-1", "researcher")
    # The way to close it works once the runtime answers.
    runtime.disconnect = _answers
    assert_success(await llm_commands.llm_session_destroy("opened-1"))
    assert runtime.disconnected == ["opened-1"]
