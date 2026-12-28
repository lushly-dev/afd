"""Overlapping stop, start, delete and state load of one agent lose no LLM session."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest
from afd import success
from afd.testing import assert_error, assert_success

from botcore_agents.config import AgentConfig, AgentsPluginConfig
from botcore_agents.orchestrator import AgentOrchestrator


class Gates:
    """Hold the next call of a named kind until the test releases it."""

    def __init__(self) -> None:
        self._held: dict[str, tuple[asyncio.Event, asyncio.Event]] = {}

    def hold(self, kind: str) -> tuple[asyncio.Event, asyncio.Event]:
        """Return the events ``reached`` (set by the call) and ``release`` (set by the test)."""
        self._held[kind] = (asyncio.Event(), asyncio.Event())
        return self._held[kind]

    async def passes(self, kind: str) -> None:
        if kind in self._held:
            reached, release = self._held.pop(kind)
            reached.set()
            await release.wait()


class Sessions(Gates):
    """LLM session commands that remember which sessions are open."""

    def __init__(self) -> None:
        super().__init__()
        self.open: set[str] = set()
        self.created = 0

    async def create(self, **_kwargs):
        await self.passes("create")
        self.created += 1
        session_id = f"session-{self.created}"
        self.open.add(session_id)
        return success(data={"session_id": session_id})

    async def destroy(self, session_id: str):
        await self.passes("destroy")
        self.open.discard(session_id)
        return success(data={"session_id": session_id, "status": "destroyed"})


class MemoryBackend(Gates):
    snapshot = None

    async def save(self, snapshot) -> None:
        await self.passes("save")
        self.snapshot = snapshot

    async def load(self):
        await self.passes("load")
        return self.snapshot

    async def clear(self) -> None:
        self.snapshot = None


@pytest.fixture()
def sessions():
    fake = Sessions()
    with (
        patch("botcore_agents.orchestrator.llm_session_create", fake.create),
        patch("botcore_agents.orchestrator.llm_session_destroy", fake.destroy),
    ):
        yield fake


@pytest.fixture()
def backend() -> MemoryBackend:
    return MemoryBackend()


@pytest.fixture()
async def orch(sessions, backend) -> AgentOrchestrator:
    """An orchestrator with a created, stopped agent and a saved snapshot of it."""
    coder = AgentConfig(name="coder", role="coder", model="test-model")
    config = AgentsPluginConfig(agents={"coder": coder})
    orch = AgentOrchestrator(config, backend=backend)
    assert_success(await orch.create_agent("coder"))
    assert_success(await orch.save_state())
    return orch


def status(orch: AgentOrchestrator) -> str:
    return orch.get_agent_status("coder").data["status"]


async def test_state_load_is_refused_while_an_agent_runs(orch, sessions):
    assert_success(await orch.start_agent("coder"))
    loaded = await orch.load_state()
    await orch.stop_agent("coder")

    assert sessions.open == set()
    assert_error(loaded, "AGENTS_RUNNING")
    assert "'coder'" in loaded.error.message
    assert "agent_stop" in loaded.error.suggestion
    # The suggestion works.
    assert assert_success(await orch.load_state())["restored"] is True


async def test_state_load_is_refused_while_an_agent_starts(orch, sessions):
    opening, open_it = sessions.hold("create")
    starting = asyncio.create_task(orch.start_agent("coder"))
    await opening.wait()
    loaded = await orch.load_state()
    open_it.set()
    assert_success(await starting)
    await orch.stop_agent("coder")

    assert sessions.open == set()
    assert_error(loaded, "AGENTS_RUNNING")
    assert "'coder'" in loaded.error.message


async def test_state_load_is_refused_when_an_agent_starts_during_the_read(orch, sessions, backend):
    reading, finish_reading = backend.hold("load")
    loading = asyncio.create_task(orch.load_state())
    await reading.wait()
    assert_success(await orch.start_agent("coder"))
    finish_reading.set()
    loaded = await loading
    await orch.stop_agent("coder")

    assert sessions.open == set()
    assert_error(loaded, "AGENTS_RUNNING")


async def test_a_restart_between_two_stops_keeps_its_session_tracked(orch, sessions):
    assert_success(await orch.start_agent("coder"))
    closing, close_it = sessions.hold("destroy")
    first = asyncio.create_task(orch.stop_agent("coder"))
    await closing.wait()
    second = await orch.stop_agent("coder")
    restarted = await orch.start_agent("coder")
    close_it.set()
    assert_success(await first)

    if not restarted.success:
        assert_success(await orch.start_agent("coder"))
    await orch.stop_agent("coder")
    assert sessions.open == set()
    for refused in (second, restarted):
        assert_error(refused, "AGENT_STOPPING")
        assert "Wait for agent_stop to finish" in refused.error.suggestion


async def test_a_stopping_agent_is_not_deleted_and_takes_no_task(orch, sessions):
    assert_success(await orch.start_agent("coder"))
    closing, close_it = sessions.hold("destroy")
    stopping = asyncio.create_task(orch.stop_agent("coder"))
    await closing.wait()
    deleted = await orch.delete_agent("coder")
    assigned = await orch.assign_task("Work", agent="coder")
    close_it.set()
    assert_success(await stopping)

    assert_error(deleted, "AGENT_MUST_BE_STOPPED")
    assert "Wait for agent_stop to finish" in deleted.error.suggestion
    assert_error(assigned, "AGENT_STOPPING")
    assert "use agent_start and repeat this call" in assigned.error.suggestion
    assert orch.tasks == {}
    assert_success(await orch.delete_agent("coder"))


async def test_a_task_for_a_role_does_not_go_to_a_stopping_agent(orch, sessions):
    assert_success(await orch.start_agent("coder"))
    closing, close_it = sessions.hold("destroy")
    stopping = asyncio.create_task(orch.stop_agent("coder"))
    await closing.wait()
    await orch.assign_task("Work", role="coder")
    close_it.set()
    assert_success(await stopping)

    (task,) = orch.tasks.values()
    assert task.assigned_agent == "coder-1"


async def test_a_stop_during_a_start_says_the_agent_is_starting(orch, sessions):
    opening, open_it = sessions.hold("create")
    starting = asyncio.create_task(orch.start_agent("coder"))
    await opening.wait()
    stopped = await orch.stop_agent("coder")
    assigned = await orch.assign_task("Work", agent="coder")
    open_it.set()
    assert_success(await starting)

    assert_error(assigned, "AGENT_STARTING")
    assert "then repeat this call" in assigned.error.suggestion
    assert_error(stopped, "AGENT_STARTING")
    assert "Wait for agent_start to finish, then use agent_stop" in stopped.error.suggestion
    # The suggestion works.
    assert_success(await orch.stop_agent("coder"))
    assert sessions.open == set()


async def test_cancelling_a_stuck_start_leaves_the_agent_stopped(orch, sessions):
    opening, _never = sessions.hold("create")
    starting = asyncio.create_task(orch.start_agent("coder"))
    await opening.wait()
    stopped = await orch.stop_agent("coder")
    starting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await starting

    assert "cancel the call that is starting the agent" in stopped.error.suggestion
    assert status(orch) == "stopped"
    assert_success(await orch.start_agent("coder"))
    assert_success(await orch.stop_agent("coder"))
    assert sessions.open == set()


async def test_a_stop_cancelled_while_the_session_closes_can_be_repeated(orch, sessions):
    assert_success(await orch.start_agent("coder"))
    closing, _never = sessions.hold("destroy")
    stopping = asyncio.create_task(orch.stop_agent("coder"))
    await closing.wait()
    stopping.cancel()
    with pytest.raises(asyncio.CancelledError):
        await stopping

    assert_success(await orch.stop_agent("coder"))
    assert sessions.open == set()


async def test_a_stuck_autosave_after_a_start_does_not_block_the_stop(orch, sessions, backend):
    orch.config.state.autosave = True
    saving, finish_saving = backend.hold("save")
    starting = asyncio.create_task(orch.start_agent("coder"))
    await saving.wait()

    assert_success(await orch.stop_agent("coder"))
    assert sessions.open == set()
    finish_saving.set()
    # The start's result still names the session it opened.
    assert assert_success(await starting)["session_id"] == "session-1"


@pytest.mark.parametrize("held", ["create", "save"])
async def test_a_cancelled_role_task_removes_the_agent_it_was_creating(
    orch, sessions, backend, held
):
    orch.config.state.autosave = True
    reached, _never = (sessions if held == "create" else backend).hold(held)
    assigning = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await reached.wait()
    assert set(orch.agents) == {"coder", "coder-1"}
    assigning.cancel()
    with pytest.raises(asyncio.CancelledError):
        await assigning

    assert set(orch.agents) == {"coder"}
    assert set(backend.snapshot.agents) == {"coder"}
    assert sessions.open == set()


async def test_a_cancelled_role_task_leaves_an_agent_that_existed_before(orch, sessions, backend):
    assert_success(await orch.start_agent("coder"))
    orch.config.state.autosave = True
    saving, _never = backend.hold("save")
    assigning = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await saving.wait()
    assigning.cancel()
    with pytest.raises(asyncio.CancelledError):
        await assigning

    assert set(orch.agents) == {"coder"}
    assert status(orch) == "idle"
    assert sessions.open == {"session-1"}


async def test_a_cancelled_role_task_leaves_its_agent_to_a_caller_that_restarts_it(
    orch, sessions, backend
):
    orch.config.state.autosave = True
    started, _never = backend.hold("save")
    assigning = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await started.wait()
    stopped, finish_stop = backend.hold("save")
    assigning.cancel()
    # The clean-up has stopped the agent and is saving that; the limit only ends a hang.
    await asyncio.wait_for(stopped.wait(), 2)
    assert_success(await orch.start_agent("coder-1"))
    finish_stop.set()
    with pytest.raises(asyncio.CancelledError):
        await assigning

    assert_success(await orch.stop_agent("coder-1"))
    assert sessions.open == set()


async def test_a_cancelled_role_task_leaves_its_agent_to_a_caller_that_stops_it(
    orch, sessions, backend
):
    orch.config.state.autosave = True
    started, _never = backend.hold("save")
    assigning = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await started.wait()
    closing, close_it = sessions.hold("destroy")
    stopping = asyncio.create_task(orch.stop_agent("coder-1"))
    await closing.wait()
    assigning.cancel()
    with pytest.raises(asyncio.CancelledError):
        await assigning
    kept = set(orch.agents)
    close_it.set()
    assert_success(await stopping)

    assert kept == {"coder", "coder-1"}
    assert_success(await orch.delete_agent("coder-1"))
    assert sessions.open == set()


async def test_two_tasks_for_a_role_run_on_two_agents(orch, sessions, backend, mock_llm_chat):
    orch.config.state.autosave = True
    reply = mock_llm_chat.return_value

    async def chat(**_kwargs):
        await sessions.passes("chat")
        return reply

    mock_llm_chat.side_effect = chat
    saving, finish_saving = backend.hold("save")
    first = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await saving.wait()
    chatting, finish_chat = sessions.hold("chat")
    second = asyncio.create_task(orch.assign_task("More work", role="coder"))
    await chatting.wait()
    finish_saving.set()
    first_result = await first
    finish_chat.set()

    assert assert_success(await second)["agent"] == "coder-1"
    assert assert_success(first_result)["agent"] == "coder-2"


@pytest.mark.parametrize(("delete", "agent"), [(False, "coder-2"), (True, "coder-1")])
async def test_a_role_task_replaces_an_agent_stopped_before_it_began(
    orch, sessions, backend, mock_llm_chat, delete, agent
):
    orch.config.state.autosave = True
    saving, finish_saving = backend.hold("save")
    assigning = asyncio.create_task(orch.assign_task("Work", role="coder"))
    await saving.wait()
    assert_success(await orch.stop_agent("coder-1"))
    if delete:
        assert_success(await orch.delete_agent("coder-1"))
    finish_saving.set()

    assert assert_success(await assigning)["agent"] == agent


async def test_a_role_task_stops_looking_when_every_agent_is_taken_away(orch, sessions):
    orch.config.max_agents = 2
    start_agent = orch.start_agent

    async def start_then_lose(name):
        started = await start_agent(name)
        assert_success(await orch.stop_agent(name))
        assert_success(await orch.delete_agent(name))
        return started

    with patch.object(orch, "start_agent", start_then_lose):
        result = await orch.assign_task("Work", role="coder")

    assert_error(result, "AGENT_NOT_FOUND")
    assert sessions.created == 3
    assert sessions.open == set()


async def test_a_role_task_whose_session_raises_leaves_no_agent(orch, sessions):
    assert_success(await orch.delete_agent("coder"))
    failing = patch(
        "botcore_agents.orchestrator.llm_session_create", side_effect=RuntimeError("boom")
    )
    with failing, pytest.raises(RuntimeError, match="boom"):
        await orch.assign_task("Work", role="coder")

    assert orch.agents == {}
