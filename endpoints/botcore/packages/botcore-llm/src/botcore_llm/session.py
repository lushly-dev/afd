"""In-memory session registry for active LLM sessions."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from copilot import CopilotSession


@dataclass
class SessionEntry:
    """Metadata and handle for one active LLM session."""

    session: CopilotSession
    model: str
    tools: list[str]
    agent_name: str = ""
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    config: dict[str, Any] = field(default_factory=dict)
    # The tool host this session built, closed when the session is destroyed.
    tool_host: Any = None
    # The runtime did not answer an abort, so a turn may still be running in this session.
    turn_may_be_running: bool = False
    # The session opened after its caller had gone, and the runtime did not confirm its close.
    close_unconfirmed: bool = False

    def summary(self) -> dict[str, Any]:
        """Return a JSON-serialisable summary."""
        summary: dict[str, Any] = {
            "session_id": self.session.session_id,
            "model": self.model,
            "tools": self.tools,
            "created_at": self.created_at.isoformat(),
        }
        if self.agent_name:
            summary["agent_name"] = self.agent_name
        if self.close_unconfirmed:
            summary["close_unconfirmed"] = True
        return summary


class SessionRegistry:
    """Thread-safe (single-event-loop) in-memory registry of active sessions."""

    def __init__(self) -> None:
        self._sessions: dict[str, SessionEntry] = {}

    def register(
        self,
        session_id: str,
        session: CopilotSession,
        *,
        model: str = "",
        tools: list[str] | None = None,
        config: dict[str, Any] | None = None,
        agent_name: str = "",
        tool_host: Any = None,
    ) -> SessionEntry:
        """Register a new session and return its entry.

        Args:
            session_id: Unique identifier for the session.
            session: The underlying CopilotSession.
            model: Model used for the session.
            tools: List of bridged tool names.
            config: Raw session config dict for reference.
            agent_name: Agent name for audit logging.
            tool_host: The tool host this session owns, closed on destroy.
        """
        entry = self._sessions[session_id] = SessionEntry(
            session=session,
            model=model,
            tools=tools or [],
            agent_name=agent_name,
            config=config or {},
            tool_host=tool_host,
        )
        return entry

    def get(self, session_id: str) -> SessionEntry | None:
        """Return the entry for *session_id*, or ``None``."""
        return self._sessions.get(session_id)

    def remove(self, session_id: str) -> SessionEntry | None:
        """Remove and return the entry for *session_id*, or ``None``."""
        return self._sessions.pop(session_id, None)

    def list_all(self) -> list[dict[str, Any]]:
        """Return summary dicts for all registered sessions."""
        return [entry.summary() for entry in self._sessions.values()]


# Module-level singleton
_registry = SessionRegistry()


def turn_may_be_running(session_id: str) -> bool:
    """Whether the runtime left an abort in this session unanswered."""
    entry = _registry.get(session_id)
    return entry is not None and entry.turn_may_be_running


def get_session_registry() -> SessionRegistry:
    """Return the module-level session registry singleton."""
    return _registry
