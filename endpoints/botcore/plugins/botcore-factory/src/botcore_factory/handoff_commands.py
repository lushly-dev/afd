"""The Phase 3 remote handoff commands, and their policies.

Served on both ``factory`` and ``factory-cell`` so cells running on machines other than the
lane host can inspect the lane, hand off reviewed branches, watch their own events, and sync
ejected branches and logs back.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from afd import CommandResult, success
from botcore.host import CommandPolicy

from botcore_factory import handoff
from botcore_factory.commands import GIT, executor
from botcore_factory.runtime import Factory

HANDOFF_POLICIES: dict[str, CommandPolicy] = {
    "lane_handoff_status": CommandPolicy(("subprocess",), GIT),
    "lane_handoff": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "lane_handoff_watch": CommandPolicy(("subprocess", "history-write"), GIT),
    "lane_handoff_sync": CommandPolicy(("subprocess", "history-write"), GIT),
}


def make_handoff_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    execute = executor()

    async def lane_handoff_status(
        limit: int | None = None, cursor: str | None = None
    ) -> CommandResult[Any]:
        """Read the lane's queue, total active cells, and this machine's cells from any machine.

        Args:
            limit: The most entries in each list (1 to 500, default 100).
            cursor: The nextCursor of the previous page.
        """
        return await execute(lambda: success(handoff.handoff_status(get(), limit, cursor)))

    async def lane_handoff(
        worktree: str, title: str | None = None, body_file: str | None = None
    ) -> CommandResult[Any]:
        """Hand a reviewed, committed branch to the lane from a machine that is not the lane host.

        Args:
            worktree: The cell's worktree; its branch must have a registered cell.
            title: The PR title; the previous attempt's when left out.
            body_file: The PR body file in the worktree; the previous attempt's when left out.
        """

        def body() -> CommandResult[Any]:
            data = handoff.handoff(get(), worktree, title, body_file)
            return success(
                data,
                reasoning=f"{data['branch']} {data['state']} at position {data['position']}",
            )

        return await execute(body)

    async def lane_handoff_watch(
        consumer: str, timeout_ms: int | None = None
    ) -> CommandResult[Any]:
        """Wait for open events belonging to this machine's cells not yet delivered to consumer.

        Args:
            consumer: Who reads, e.g. this machine's alias; each event is delivered at most once.
            timeout_ms: How long to wait in milliseconds; over MCP pass at most 300000 (five
                minutes) so the call stays within tool timeouts. No limit when left out.
        """
        return await execute(lambda: success(handoff.handoff_watch(get(), consumer, timeout_ms)))

    async def lane_handoff_sync(worktree: str) -> CommandResult[Any]:
        """Fetch the lane's copy of the branch and the latest ejection's log into the worktree.

        Args:
            worktree: The remote cell's worktree.
        """
        return await execute(lambda: success(handoff.handoff_sync(get(), worktree)))

    return [
        lane_handoff_status,
        lane_handoff,
        lane_handoff_watch,
        lane_handoff_sync,
    ]
