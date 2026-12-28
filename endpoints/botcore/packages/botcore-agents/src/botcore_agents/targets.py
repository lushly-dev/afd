"""Execution-target resolution for the agent orchestrator.

``TargetResolutionMixin`` picks the agent a task runs on: a named agent, or an
instance for a role, spawning one from the role's config template when the pool
has room. ``AgentOrchestrator`` mixes it in.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from afd import CommandResult, error, success
from botcore_llm.session import turn_may_be_running

from .errors import agent_not_found, restart_needed
from .models import AgentHealth, AgentState

if TYPE_CHECKING:
    from .config import AgentConfig, AgentsPluginConfig
    from .lifecycle import AgentLifecycle


class TargetResolutionMixin:
    """Resolve the agent that runs a task; mixed into ``AgentOrchestrator``."""

    _config: AgentsPluginConfig
    _agents: dict[str, AgentState]
    _lifecycle: AgentLifecycle

    if TYPE_CHECKING:

        async def start_agent(self, name: str) -> CommandResult[dict]: ...

        async def stop_agent(self, name: str) -> CommandResult[dict]: ...

        async def delete_agent(self, name: str) -> CommandResult[dict]: ...

    async def _resolve_agent_for_role(self, role: str) -> CommandResult[dict]:
        """Find an idle agent for *role*, or spawn a new instance.

        Search order:
        1. Existing idle agent with matching role → use it
        2. Pool has capacity → create + start a new instance from the role template
        3. All at capacity → return error
        """
        # 1. Find an instance with capacity
        for name, state in self._agents.items():
            if (
                state.config.role == role
                and name not in self._lifecycle
                and state.health.status in ("idle", "busy")
                and not turn_may_be_running(state.session_id)
                and len(state.active_tasks) < state.config.max_concurrent_tasks
            ):
                return success(
                    data={"name": name},
                    reasoning=f"Reusing agent {name!r} for role {role!r}",
                )

        # 2. Find the config template for this role
        template_config = self._find_role_config(role)
        if template_config is None:
            return error(
                "ROLE_NOT_CONFIGURED",
                f"No agent configuration with role={role!r}",
                suggestion=f'Add role = "{role}" to an agent config in botcore.toml',
            )

        # 3. Check pool capacity
        if len(self._agents) >= self._config.max_agents:
            for name, state in self._agents.items():
                if state.config.role == role and turn_may_be_running(state.session_id):
                    return self._lifecycle.refusal(name, "task") or restart_needed(name)
            return error(
                "MAX_AGENTS_REACHED",
                f"Agent pool is full ({self._config.max_agents} max) "
                f"and no idle {role!r} agents available",
                suggestion="Stop idle agents or increase max_agents",
            )

        # 4. Create + start a new instance
        instance_name = self._next_instance_name(role)
        agent_config = template_config.model_copy(update={"name": instance_name})
        health = AgentHealth(name=instance_name, status="stopped")
        state = AgentState(config=agent_config, health=health)
        self._agents[instance_name] = state

        try:
            start_result = await self.start_agent(instance_name)
        except (Exception, asyncio.CancelledError):
            await asyncio.shield(self._discard_instance(instance_name, state))
            raise
        if not start_result.success:
            # Clean up the created-but-failed-to-start agent
            del self._agents[instance_name]
            err = start_result.error
            return error(
                "ROLE_SPAWN_FAILED",
                f"Spawned {instance_name!r} for role {role!r} but failed to start: "
                f"{err.message if err is not None else 'unknown error'}",
                suggestion=(
                    err.suggestion
                    if err is not None and err.suggestion
                    else "Check agent configuration and retry"
                ),
            )

        return success(
            data={"name": instance_name, "spawned": True},
            reasoning=f"Spawned new agent {instance_name!r} for role {role!r}",
        )

    async def _discard_instance(self, name: str, state: AgentState) -> None:
        """Remove an instance whose assignment was cancelled or failed before it got the task."""
        # The cancel can come after the session opened, when another task may have taken it.
        if self._agents.get(name) is not state or state.active_tasks:
            return
        if state.health.status != "stopped":
            await self.stop_agent(name)
        # Refused if another caller is stopping it, or has started it again; then it is theirs.
        if self._agents.get(name) is state:
            await self.delete_agent(name)

    def _find_role_config(self, role: str) -> AgentConfig | None:
        """Return the first configured agent template matching *role*.

        Uses insertion-order (dict order) so the first matching entry
        in ``[plugins.agents.agents]`` wins.
        """
        for cfg in self._config.agents.values():
            if cfg.role == role:
                return cfg
        return None

    def _next_instance_name(self, role: str) -> str:
        """Generate the next sequential instance name for *role*."""
        idx = 1
        while f"{role}-{idx}" in self._agents:
            idx += 1
        return f"{role}-{idx}"

    async def _resolve_execution_target(
        self,
        *,
        agent: str,
        role: str,
    ) -> CommandResult[dict]:
        if not agent and not role:
            return error(
                "NO_TARGET",
                "Provide either 'agent' or 'role' to assign the task",
                suggestion="Pass agent='name' or role='pm'",
            )

        if agent:
            return self._check_takes_task(agent)

        # Starting an agent awaits, so it can be taken, stopped or deleted before this call
        # gets it. Then look for one again.
        for _ in range(self._config.max_agents + 1):
            resolved = await self._resolve_agent_for_role(role)
            if not resolved.success:
                return resolved
            if not resolved.data or "name" not in resolved.data:
                return error(
                    "ROLE_RESOLUTION_ERROR",
                    f"Resolved role {role!r} without an agent name",
                    suggestion="Check agent role configuration and retry",
                )
            checked = self._check_takes_task(resolved.data["name"])
            if checked.success:
                break
        return checked

    def _check_takes_task(self, agent: str) -> CommandResult[dict]:
        """Return *agent*'s name if it can take a task now, or the error that says why not."""
        if agent not in self._agents:
            return agent_not_found(agent)

        if refusal := self._lifecycle.refusal(agent, "task"):
            return refusal

        state = self._agents[agent]
        if state.health.status == "stopped":
            return error(
                "AGENT_NOT_STARTED",
                f"Agent {agent!r} is not started",
                suggestion="Use agent_start, then repeat this call",
            )

        if turn_may_be_running(state.session_id):
            return restart_needed(agent)

        if len(state.active_tasks) >= state.config.max_concurrent_tasks:
            return error(
                "AGENT_AT_CAPACITY",
                f"Agent {agent!r} is at capacity "
                f"({state.config.max_concurrent_tasks} concurrent tasks)",
                suggestion="Wait for its task to finish (agent_status shows current_task) or "
                "cancel it with task_cancel, then repeat this call",
            )

        return success(
            data={"name": agent},
            reasoning=f"Agent {agent!r} selected for task execution",
        )
