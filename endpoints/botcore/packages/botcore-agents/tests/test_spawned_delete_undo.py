"""agent_delete offers an undo only when agent_create can bring the agent back."""

from __future__ import annotations

from unittest.mock import patch

from afd import success

from botcore_agents.config import AgentConfig, AgentsPluginConfig
from botcore_agents.orchestrator import AgentOrchestrator


async def _create(**_kwargs):
    return success(data={"session_id": "session-1"})


async def _destroy(session_id: str):
    return success(data={"session_id": session_id, "status": "destroyed"})


def _orchestrator() -> AgentOrchestrator:
    return AgentOrchestrator(
        AgentsPluginConfig(agents={"pm": AgentConfig(name="pm", role="pm", model="test-model")})
    )


async def test_undo_of_a_configured_agents_delete_restores_it():
    orch = _orchestrator()
    await orch.create_agent("pm")
    deleted = await orch.delete_agent("pm")
    assert deleted.undo_command == "agent_create"
    undone = await orch.create_agent(**deleted.undo_args)
    assert undone.success


async def test_delete_of_a_role_instance_offers_no_undo():
    orch = _orchestrator()
    with (
        patch("botcore_agents.orchestrator.llm_session_create", _create),
        patch("botcore_agents.orchestrator.llm_session_destroy", _destroy),
    ):
        spawned = await orch._resolve_agent_for_role("pm")
        await orch.stop_agent(spawned.data["name"])
    deleted = await orch.delete_agent(spawned.data["name"])
    assert deleted.success
    assert deleted.undo_command is None
    assert deleted.undo_args is None
