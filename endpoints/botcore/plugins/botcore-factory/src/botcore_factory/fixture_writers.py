"""The fixture world's writer tokens (#4365): ``writers[]`` in the world file and the session
writers bound in ``session-writers.json`` beside it, as the gateway's ``writer-*`` commands and
a session's lazy writer would leave them. Split from ``fixture_parts`` by size."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from botcore_factory.world import GatewayError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld


def fail(store: FixtureWorld, kind: str, key: str | None = None) -> None:
    from botcore_factory.fixture_parts import _fail

    _fail(store, kind, key)


def outcome(store: FixtureWorld, kind: str, key: str | None = None, default: str = "pass") -> str:
    from botcore_factory.fixture_parts import _outcome

    return _outcome(store, kind, key, default)


class FixtureWriters:
    store: FixtureWorld

    def issue_writer(self, branch: str) -> dict[str, Any]:
        """A new ``writers[]`` row for ``branch``; ``outcomes.writerIssue`` ``fail: why`` makes
        the gateway unable to issue it, and a code (``NOT_HOLDER``...) refuses it."""
        fail(self.store, "writerIssue", branch)
        refused = outcome(self.store, "writerIssue", branch, "ok")
        if refused != "ok":
            raise GatewayError(str(refused), f"The gateway refused a writer for {branch}")
        writers = self.store.data.setdefault("writers", [])
        replaced = None
        for row in writers:
            if row["branch"] == branch and not row.get("revoked"):
                row["revoked"] = True
                replaced = row["id"]
        row = {"id": f"tok_w{len(writers) + 1}", "branch": branch}
        writers.append(row)
        self.store.save()
        return {
            "id": row["id"],
            "token": f"bct_writer_{len(writers)}",
            "expiresAt": "2099-01-01T00:00:00Z",
            "replaced": replaced,
        }

    def use_session_writer(self, worktree: str, branch: str) -> None:
        """Appended to ``session-writers.json`` beside the world file (``worktree``, ``branch``),
        the writes it would bind. The real world binds the writer in memory, so this never saves
        the world: a command refused after it still leaves the world as it found it."""
        path = self.store.path.with_name("session-writers.json")
        bound = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
        bound.append({"worktree": worktree, "branch": branch})
        path.write_text(json.dumps(bound), encoding="utf-8")

    def revoke_writers(self, branch: str) -> list[str]:
        """Marks ``writers[]`` rows of ``branch`` revoked; ``outcomes.writerRevoke`` ``fail``."""
        fail(self.store, "writerRevoke", branch)
        revoked = []
        for row in self.store.data.get("writers", []):
            if row["branch"] == branch and not row.get("revoked"):
                row["revoked"] = True
                revoked.append(row["id"])
        self.store.save()
        return revoked
