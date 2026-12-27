"""Orchestrator state serialization — snapshot model, backend protocol, JSON backend."""

from __future__ import annotations

import asyncio
import logging
import os
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, Protocol, runtime_checkable

from afd import CommandResult, error, success
from pydantic import BaseModel, ConfigDict, Field

from .config import AgentConfig, AgentsPluginConfig
from .lifecycle import AgentLifecycle
from .models import AgentState, Task

logger = logging.getLogger(__name__)


class AgentSnapshot(BaseModel):
    """Portable persisted form of an agent.

    This deliberately excludes live session/runtime-only fields such as
    ``session_id``, ``active_tasks``, and ``started_at``.
    """

    model_config = ConfigDict(extra="forbid")

    name: str
    config: AgentConfig
    status_at_save: Literal["stopped", "idle", "busy", "error"] = "stopped"
    tasks_completed: int = Field(default=0, ge=0)
    tasks_failed: int = Field(default=0, ge=0)
    last_heartbeat: datetime | None = None

    @classmethod
    def from_state(cls, state: AgentState) -> AgentSnapshot:
        return cls(
            name=state.health.name,
            config=state.config.model_copy(deep=True),
            status_at_save=state.health.status,
            tasks_completed=state.health.tasks_completed,
            tasks_failed=state.health.tasks_failed,
            last_heartbeat=state.health.last_heartbeat,
        )

    def to_state(self) -> AgentState:
        """Restore a portable snapshot into a safe stopped runtime state."""
        from .models import AgentHealth

        return AgentState(
            config=self.config.model_copy(deep=True),
            health=AgentHealth(
                name=self.name,
                status="stopped",
                current_task="",
                last_heartbeat=self.last_heartbeat,
                tasks_completed=self.tasks_completed,
                tasks_failed=self.tasks_failed,
                uptime_seconds=0.0,
            ),
            session_id="",
            started_at=None,
            active_tasks=[],
        )


class TaskSnapshot(BaseModel):
    """Portable persisted form of a task."""

    model_config = ConfigDict(extra="forbid")

    id: str
    description: str
    assigned_agent: str = ""
    status: Literal["pending", "assigned", "running", "completed", "failed", "cancelled"] = (
        "pending"
    )
    priority: int = Field(default=5, ge=1, le=10)
    result: str = ""
    parent_task: str = ""
    subtasks: list[str] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    started_at: datetime | None = None
    completed_at: datetime | None = None
    retry_count: int = Field(default=0, ge=0)
    max_retries: int = Field(default=3, ge=0, le=10)

    @classmethod
    def from_task(cls, task: Task) -> TaskSnapshot:
        return cls(**task.model_dump(mode="python"))

    def to_task(self) -> Task:
        """Restore a task into a recoverable runtime form."""
        data = self.model_dump(mode="python")
        if self.status not in {"completed", "failed", "cancelled"}:
            data.update(
                {
                    "status": "pending",
                    "assigned_agent": "",
                    "result": "",
                    "started_at": None,
                    "completed_at": None,
                }
            )
        return Task(**data)


class OrchestratorSnapshot(BaseModel):
    """Point-in-time snapshot of the full orchestrator state.

    Uses dedicated snapshot models so the persisted schema remains stable
    even when runtime ``AgentState`` / ``Task`` models evolve.
    """

    model_config = ConfigDict(extra="forbid")

    version: str = "1.0"
    timestamp: datetime = Field(default_factory=lambda: datetime.now(UTC))
    config: AgentsPluginConfig
    agents: dict[str, AgentSnapshot]
    tasks: dict[str, TaskSnapshot]


@runtime_checkable
class OrchestratorStateBackend(Protocol):
    """Async interface for persisting orchestrator snapshots.

    Construction is backend-specific (file path, DB connection, etc.).
    """

    async def save(self, snapshot: OrchestratorSnapshot) -> None: ...

    async def load(self) -> OrchestratorSnapshot | None: ...

    async def clear(self) -> None: ...


class JsonStateBackend:
    """Persist snapshots as indented JSON files with atomic writes.

    Parameters
    ----------
    path:
        File path for the JSON snapshot.
    retention_hours:
        Snapshots older than this are treated as stale and ignored on load.
        Defaults to 168 (7 days).
    """

    def __init__(self, path: Path, retention_hours: int = 168) -> None:
        self._path = Path(path)
        self._retention_hours = retention_hours

    async def save(self, snapshot: OrchestratorSnapshot) -> None:
        """Write *snapshot* to disk via atomic temp-file + rename."""
        await asyncio.to_thread(self._save_sync, snapshot)

    async def load(self) -> OrchestratorSnapshot | None:
        """Read snapshot from disk, or ``None`` if missing/stale."""
        return await asyncio.to_thread(self._load_sync)

    async def clear(self) -> None:
        """Delete the persisted snapshot file, if present."""
        await asyncio.to_thread(self._clear_sync)

    # -- sync helpers (run inside to_thread) --------------------------------

    def _save_sync(self, snapshot: OrchestratorSnapshot) -> None:
        parent = self._path.parent
        parent.mkdir(parents=True, exist_ok=True)

        json_bytes = snapshot.model_dump_json(indent=2).encode()

        fd, tmp_path = tempfile.mkstemp(dir=parent, suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(json_bytes)
            os.replace(tmp_path, self._path)
        except BaseException:
            # Clean up temp file on any error
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def _load_sync(self) -> OrchestratorSnapshot | None:
        if not self._path.exists():
            return None

        raw = self._path.read_text(encoding="utf-8")
        try:
            snapshot = OrchestratorSnapshot.model_validate_json(raw)
        except (ValueError, Exception) as exc:
            logger.warning("Snapshot parse failed: %s", exc)
            return None

        # Reject stale snapshots
        age_hours = (datetime.now(UTC) - snapshot.timestamp).total_seconds() / 3600
        if age_hours > self._retention_hours:
            logger.info(
                "Ignoring stale snapshot (%.1f h old, retention=%d h)",
                age_hours,
                self._retention_hours,
            )
            return None

        return self._prune_terminal_tasks(snapshot)

    def _clear_sync(self) -> None:
        self._path.unlink(missing_ok=True)

    def _prune_terminal_tasks(self, snapshot: OrchestratorSnapshot) -> OrchestratorSnapshot:
        """Drop old terminal tasks while preserving active work."""
        terminal_statuses = {"completed", "failed", "cancelled"}
        cutoff = datetime.now(UTC)
        kept_tasks: dict[str, TaskSnapshot] = {}
        pruned = 0

        for task_id, task in snapshot.tasks.items():
            if task.status not in terminal_statuses:
                kept_tasks[task_id] = task
                continue

            finished_at = task.completed_at or task.created_at
            age_hours = (cutoff - finished_at).total_seconds() / 3600
            if age_hours > self._retention_hours:
                pruned += 1
                continue

            kept_tasks[task_id] = task

        if pruned:
            logger.info(
                "Pruned %d terminal task(s) older than retention=%d h",
                pruned,
                self._retention_hours,
            )

        return snapshot.model_copy(update={"tasks": kept_tasks})


# Persistence moved here from orchestrator.py; it keeps that module's logger name so log
# routing and filters see the same records.
_orchestrator_logger = logging.getLogger("botcore_agents.orchestrator")


class OrchestratorPersistenceMixin:
    """Snapshot, restore and autosave; mixed into ``AgentOrchestrator``."""

    _config: AgentsPluginConfig
    _agents: dict[str, AgentState]
    _lifecycle: AgentLifecycle
    _tasks: dict[str, Task]
    _progress: dict[str, dict[str, str]]
    _cancel_events: dict[str, asyncio.Event]
    _active_runs: dict[str, asyncio.Task[None]]
    _backend: OrchestratorStateBackend | None

    def _autosave_enabled(self) -> bool:
        return self._backend is not None and self._config.state.autosave

    async def _autosave_if_configured(self, reason: str) -> None:
        """Persist a best-effort snapshot after durable lifecycle changes."""
        backend = self._backend
        if backend is None or not self._autosave_enabled():
            return

        try:
            await backend.save(self._build_snapshot())
            _orchestrator_logger.debug("Autosaved orchestrator state after %s", reason)
        except Exception as exc:
            _orchestrator_logger.warning("Autosave failed after %s: %s", reason, exc)

    def _build_snapshot(self) -> OrchestratorSnapshot:
        """Create a snapshot of the current orchestrator state.

        Deep-copies agents and tasks.  Session IDs are cleared in the copy
        because sessions are not portable across processes.
        """
        agents = {name: AgentSnapshot.from_state(state) for name, state in self._agents.items()}
        tasks = {tid: TaskSnapshot.from_task(task) for tid, task in self._tasks.items()}

        return OrchestratorSnapshot(
            config=self._config.model_copy(deep=True),
            agents=agents,
            tasks=tasks,
        )

    def _restore_from_snapshot(self, snapshot: OrchestratorSnapshot) -> None:
        """Replace live state with *snapshot* contents.

        Deep-copies snapshot data so the original is not mutated.
        Restored agents are forced to ``stopped`` with cleared session
        metadata since sessions are not portable.
        """
        _orchestrator_logger.info(
            "Replacing orchestrator config from snapshot (version=%s)", snapshot.version
        )
        self._config = snapshot.config.model_copy(deep=True)
        self._tasks = {
            tid: task_snapshot.to_task() for tid, task_snapshot in snapshot.tasks.items()
        }
        self._progress.clear()
        self._cancel_events.clear()
        self._active_runs.clear()
        self._agents = {
            name: agent_snapshot.to_state() for name, agent_snapshot in snapshot.agents.items()
        }

    async def save_state(self) -> CommandResult[dict]:
        """Persist current state via the configured backend."""
        if self._backend is None:
            return error(
                "NO_BACKEND",
                "No state backend configured",
                suggestion="Pass a backend= when constructing the orchestrator",
            )
        try:
            snapshot = self._build_snapshot()
            await self._backend.save(snapshot)
            return success(
                data={
                    "saved": True,
                    "agents": len(snapshot.agents),
                    "tasks": len(snapshot.tasks),
                    "timestamp": snapshot.timestamp.isoformat(),
                },
                reasoning="Orchestrator state saved",
            )
        except Exception as exc:
            _orchestrator_logger.warning("State save failed: %s", exc)
            return error(
                "STATE_SAVE_ERROR",
                f"Failed to save state: {exc}",
                suggestion="Check that this process may write to the folder of state.path (agents "
                "plugin config) and that the disk has space, then use state_save again. Do not "
                "restart first: that drops the unsaved state",
            )

    def _refuse_load_if_live(self) -> CommandResult[dict] | None:
        """The error naming the agents whose LLM session a restore would lose; None if none."""
        live = [
            repr(name)
            for name, state in self._agents.items()
            if state.health.status != "stopped" or name in self._lifecycle
        ]
        if not live:
            return None
        return error(
            "AGENTS_RUNNING",
            f"Cannot load state while agents are running, starting or stopping: {', '.join(live)}",
            suggestion="Wait for any that is starting or stopping, stop each that still runs "
            "with agent_stop, then use state_load again",
        )

    async def load_state(self) -> CommandResult[dict]:
        """Restore state from the configured backend; refused unless every agent is stopped."""
        if self._backend is None:
            return error(
                "NO_BACKEND",
                "No state backend configured",
                suggestion="Pass a backend= when constructing the orchestrator",
            )
        if refusal := self._refuse_load_if_live():
            return refusal
        try:
            snapshot = await self._backend.load()
            if snapshot is None:
                return success(
                    data={
                        "restored": False,
                        "note": "No saved snapshot found (missing or stale)",
                    },
                    reasoning="No saved state found (missing or stale)",
                )
            # An agent may have started during the read.
            if refusal := self._refuse_load_if_live():
                return refusal
            self._restore_from_snapshot(snapshot)
            return success(
                data={
                    "restored": True,
                    "agents": len(self._agents),
                    "tasks": len(self._tasks),
                    "timestamp": snapshot.timestamp.isoformat(),
                    "note": (
                        "Agents restore as stopped and incomplete tasks restore as pending; "
                        "start an agent and use task_resume to continue work"
                    ),
                },
                reasoning="Orchestrator state restored from snapshot",
            )
        except Exception as exc:
            _orchestrator_logger.warning("State load failed: %s", exc)
            return error(
                "STATE_LOAD_ERROR",
                f"Failed to load state: {exc}",
                suggestion="Check that state.path in the agents plugin config names the state file "
                "and that this process may read it, then use state_load again. If you change the "
                "path, restart before loading",
            )
