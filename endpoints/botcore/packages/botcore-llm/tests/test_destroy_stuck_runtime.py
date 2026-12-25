"""Destroying a session finishes even when the runtime or a plugin never answers."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from afd.testing import assert_success

from botcore_llm import commands
from botcore_llm.commands import llm_session_destroy, llm_session_list
from botcore_llm.session import get_session_registry

SESSION_ID = "stuck"


async def _never() -> None:
    await asyncio.Event().wait()


async def _answers() -> None:
    return None


async def _refuses() -> None:
    raise RuntimeError("connection lost")


class ToolHost:
    def __init__(self, close=_answers) -> None:
        self.closed = 0
        self._close = close

    async def aclose(self) -> None:
        self.closed += 1
        await self._close()


@pytest.fixture()
def register(monkeypatch):
    # Raising is off so that the tests also run, and fail, without the limit.
    monkeypatch.setattr(commands, "_CLOSE_TIMEOUT", 0.01, raising=False)

    def _register(disconnect, tool_host: ToolHost) -> None:
        session = SimpleNamespace(session_id=SESSION_ID, disconnect=disconnect)
        get_session_registry().register(SESSION_ID, session, tool_host=tool_host)

    yield _register
    get_session_registry().remove(SESSION_ID)


async def _destroy():
    # The outer limit only ends a hang; a pass never reaches it.
    result = await asyncio.wait_for(llm_session_destroy(SESSION_ID), 2)
    assert_success(result)
    assert result.data["status"] == "destroyed"
    assert (await llm_session_list()).data == []
    return result


@pytest.mark.parametrize("disconnect", [_never, _refuses])
async def test_an_unconfirmed_disconnect_still_destroys_the_session(register, disconnect) -> None:
    host = ToolHost()
    register(disconnect, host)
    result = await _destroy()

    assert host.closed == 1
    assert [w.code for w in result.warnings or []] == ["DISCONNECT_UNCONFIRMED"]
    assert "did not confirm the disconnect" in result.reasoning


async def test_a_tool_host_that_never_closes_does_not_block_destroy(register) -> None:
    host = ToolHost(close=_never)
    register(_answers, host)
    result = await _destroy()

    assert host.closed == 1
    assert [w.code for w in result.warnings or []] == ["TOOL_HOST_CLOSE_UNCONFIRMED"]


async def test_a_confirmed_destroy_has_no_warning(register) -> None:
    register(_answers, ToolHost())
    result = await _destroy()

    assert not result.warnings
    assert result.reasoning == f"Session {SESSION_ID} destroyed"
