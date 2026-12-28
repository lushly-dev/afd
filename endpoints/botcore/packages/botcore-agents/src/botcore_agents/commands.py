"""Agent orchestration commands.

Each command follows the botcore convention: ``async def`` returning
``CommandResult[T]`` and using ``success()`` / ``error()`` from AFD.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncGenerator

from afd import CommandResult
from afd.core.streaming import StreamChunk

from . import orchestrator as orchestrator_mod
from .config import AgentsPluginConfig, get_agents_config
from .orchestrator import get_orchestrator, reset_orchestrator
from .state import JsonStateBackend, OrchestratorStateBackend

logger = logging.getLogger(__name__)

# Module-level config — set by the plugin at startup, or lazy-default.
_config: AgentsPluginConfig | None = None
_backend: OrchestratorStateBackend | None = None


def _get_config() -> AgentsPluginConfig:
    global _config
    if _config is None:
        _config = get_agents_config()
    return _config


def set_config(config: AgentsPluginConfig | None) -> None:
    """Allow the plugin to inject config at registration time.

    The same configuration again keeps the orchestrator and its agents: resolving an agent's
    connector tools builds botcore's namespace, which configures every plugin again, this one
    included (lushly-dev/afd#780). A different configuration starts a new orchestrator.
    """
    global _backend, _config
    if config is not None and config == _config:
        return
    live = orchestrator_mod._orchestrator
    if config is not None and live is not None and live.agents:
        logger.info(
            "A changed agents configuration drops %d agent(s): %s",
            len(live.agents),
            ", ".join(sorted(live.agents)),
        )
    _config = config
    _backend = None
    reset_orchestrator()


def _get_backend() -> OrchestratorStateBackend | None:
    global _backend
    if _backend is not None:
        return _backend

    config = _get_config()
    if not config.state.enabled:
        return None

    from botcore.utils.workspace import find_workspace

    workspace = find_workspace()
    path = config.state.resolve_path(workspace)
    _backend = JsonStateBackend(path, retention_hours=config.state.retention_hours)
    return _backend


def _get_orch():
    return get_orchestrator(_get_config(), backend=_get_backend())


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------


async def agent_create(name: str) -> CommandResult[dict]:
    """Create an agent from the configured agent pool."""
    return await _get_orch().create_agent(name)


async def agent_delete(name: str) -> CommandResult[dict]:
    """Delete a stopped agent from the configured pool."""
    return await _get_orch().delete_agent(name)


async def agent_start(name: str) -> CommandResult[dict]:
    """Start a created agent by initialising its LLM session."""
    return await _get_orch().start_agent(name)


async def agent_stop(name: str) -> CommandResult[dict]:
    """Stop a running agent and destroy its LLM session."""
    return await _get_orch().stop_agent(name)


async def agent_status(name: str) -> CommandResult[dict]:
    """Get the health snapshot for a named agent."""
    return _get_orch().get_agent_status(name)


async def agent_heartbeat(name: str) -> CommandResult[dict]:
    """Update agent heartbeat and return health status."""
    return _get_orch().heartbeat(name)


async def task_assign(
    description: str,
    agent: str = "",
    role: str = "",
    priority: int = 5,
) -> CommandResult[dict]:
    """Assign a task to a running agent or a role.

    Pass *agent* to target a specific instance, or *role* to let the
    orchestrator pick an idle agent of that role (spawning a new instance
    if all are busy and pool capacity allows). *priority* is a whole number
    from 1 to 10.
    """
    return await _get_orch().assign_task(description, agent=agent, role=role, priority=priority)


async def task_resume(
    task_id: str,
    agent: str = "",
    role: str = "",
) -> CommandResult[dict]:
    """Resume a pending or assigned task."""
    return await _get_orch().resume_task(task_id=task_id, agent=agent, role=role)


def task_assign_stream(
    description: str,
    agent: str = "",
    role: str = "",
    priority: int = 5,
) -> AsyncGenerator[StreamChunk, None]:
    """Assign a task and stream its progress as afd chunks; see ``task_stream``.

    Not a registered command: ``task_assign`` collects this stream.
    """
    return _get_orch().assign_task_stream(description, agent=agent, role=role, priority=priority)


def task_resume_stream(
    task_id: str,
    agent: str = "",
    role: str = "",
) -> AsyncGenerator[StreamChunk, None]:
    """Resume a task and stream its progress as afd chunks; see ``task_stream``."""
    return _get_orch().resume_task_stream(task_id, agent=agent, role=role)


async def task_status(task_id: str) -> CommandResult[dict]:
    """Get task details by task ID.

    While the task runs, the result also has ``partial_result`` (the reply text
    streamed so far) and ``progress_message`` (the latest progress, such as
    "Message sent" or "Running grep").
    """
    return _get_orch().get_task(task_id)


async def task_list(
    status: str | None = None,
    agent: str | None = None,
) -> CommandResult[dict]:
    """List tracked tasks, optionally filtered by status or assigned agent."""
    return _get_orch().list_tasks(status=status, agent=agent)


async def task_cancel(task_id: str) -> CommandResult[dict]:
    """Cancel a pending, assigned, or running task by ID."""
    return await _get_orch().cancel_task(task_id)


async def team_status() -> CommandResult[dict]:
    """Get a team-wide status overview across all agents and tasks."""
    return _get_orch().get_team_status()


async def state_save() -> CommandResult[dict]:
    """Persist orchestrator state to the configured backend."""
    return await _get_orch().save_state()


async def state_load() -> CommandResult[dict]:
    """Restore orchestrator state from the configured backend; every agent must be stopped."""
    return await _get_orch().load_state()


AGENT_COMMANDS: list = [
    agent_create,
    agent_delete,
    agent_start,
    agent_stop,
    agent_status,
    agent_heartbeat,
    task_assign,
    task_resume,
    task_status,
    task_list,
    task_cancel,
    team_status,
    state_save,
    state_load,
]
