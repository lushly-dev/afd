"""The factory's AFD commands, as a host serves them, and their policies.

Each host binds its own ``Factory`` (world, state, adapter, target), so the commands are made
per host by ``make_commands``; their names, signatures and docstrings are what the host
catalog publishes. Command names are AFD's kebab-case (``issue-check``) as snake_case Python
functions (``issue_check``), and so are their inputs.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Annotated, Any

from afd import CommandResult, success
from botcore.host import CommandPolicy
from pydantic import Field, StrictInt

from botcore_factory import (
    cells,
    dials,
    events,
    foreman,
    intake,
    lane_priority,
    lane_process,
    queue,
    status,
    trunk_commands,
)
from botcore_factory.gateway.commands import ReviewLane
from botcore_factory.runtime import Factory, guarded, paginate

GITHUB = ("gh",)
GIT = ("gh", "git")

#: Effects per command: ``subprocess`` for anything that runs gh or git, ``service`` for
#: GitHub writes, ``history-write`` for the lane's state, ``inspect`` for local reads.
POLICIES: dict[str, CommandPolicy] = {
    "issue_check": CommandPolicy(("subprocess",), capabilities=GITHUB),
    # Reads GitHub and (when lane.slots > 1) host records on origin; notices a dead lane.
    "lane_status": CommandPolicy(("subprocess", "history-write"), capabilities=GIT),
    # The seven calls that can take the foreman lease return its token (foremanToken), so AFD's
    # journal never records them without redaction (lushly-dev/afd#2609).
    "cell_register": CommandPolicy(("subprocess", "service", "history-write"), GITHUB, secret=True),
    "dial_get": CommandPolicy(("inspect",)),
    "dial_set": CommandPolicy(
        lambda args: (
            ("subprocess", "history-write")
            if args.get("key") == "lane.slots"
            else ("history-write",)
        ),
        capabilities=GIT,
        possible_effects=("subprocess", "history-write"),
        confirm=lambda args: (
            isinstance(args.get("key"), str)
            and (dial := dials.DIALS.get(args["key"])) is not None
            and dial.owner_only
        ),
        confirm_prompt=(
            "Setting an owner-only review.* dial changes the improvement loop; "
            "confirm the owner intends this."
        ),
        require_human=True,
        secret=True,
    ),
    # Runs git and the adapter's checks in the worktree, pushes the head to origin.
    "lane_enqueue": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "review_record": CommandPolicy(("subprocess", "service"), GIT),
    # Marks events delivered; their compact status reads GitHub.
    "lane_wait": CommandPolicy(("subprocess", "history-write"), GITHUB, secret=True),
    "event_resolve": CommandPolicy(("history-write",)),
    "lane_pause": CommandPolicy(("history-write",)),
    "lane_resume": CommandPolicy(("history-write",)),
    "cell_attach": CommandPolicy(("history-write",)),
    "gate_allow": CommandPolicy(("history-write",)),
    "lane_drop": CommandPolicy(("subprocess", "service", "history-write"), GIT, secret=True),
    # Reorders the lane's queue in its state; reads and writes nothing else.
    "lane_prioritize": CommandPolicy(("history-write",), secret=True),
    # Reads T3 Code's usage caches on this machine.
    "plan_list": CommandPolicy(("inspect",)),
    # Local Trunk: read-only merge check against the trunk tip and indexed change record read.
    "check_plan": CommandPolicy(("subprocess",), capabilities=GIT),
    "change_get": CommandPolicy(("inspect",)),
}


def executor() -> Callable[[Callable[[], CommandResult[Any]]], Awaitable[CommandResult[Any]]]:
    """Run a command body in a thread, turning refusals and outside failures into errors."""

    async def execute(body: Callable[[], CommandResult[Any]]) -> CommandResult[Any]:
        # gh and git block; a thread keeps an MCP host's event loop free meanwhile.
        return await asyncio.to_thread(guarded, body)

    return execute


def _page_report(report: dict[str, Any], limit: int | None, cursor: str | None) -> dict[str, Any]:
    """Page issue-check's lists. ``trustedAuthors`` is not a list: it says why every author
    reads as outside, so it is returned whole on every page."""
    trusted = report.pop("trustedAuthors", None)
    data = paginate(report, limit, cursor)
    if trusted is not None:
        data["trustedAuthors"] = trusted
    return data


def make_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    """The commands of one host; ``get`` returns that host's Factory."""
    run = executor()

    async def issue_check(
        numbers: list[int] | None = None, limit: int | None = None, cursor: str | None = None
    ) -> CommandResult[Any]:
        """List untriaged issues, rule violations, the dispatch order and expired claims.

        Args:
            numbers: Check only these issues; every open issue when left out.
            limit: The most entries in each list (1 to 500, default 100).
            cursor: The nextCursor of the previous page.
        """

        def body() -> CommandResult[Any]:
            report = intake.check(intake.read_backlog(get(), numbers))
            data = _page_report(report, limit, cursor)
            return success(
                data,
                reasoning=(
                    f"{len(report['dispatchable'])} dispatchable, {len(report['untriaged'])} "
                    f"untriaged, {len(report['violations'])} rule violations, "
                    f"{len(report['staleClaims'])} stale claims"
                ),
            )

        return await run(body)

    async def cell_register(
        issues: list[int],
        branch: str,
        route: str,
        thread: str | None = None,
        session: str | None = None,
        related_because: str | None = None,
        provider_instance: str | None = None,
        config_revision: str | None = None,
    ) -> CommandResult[Any]:
        """Claim issues for a new cell on GitHub and assign it a plan: the highest pace among
        the plans whose provider cells.providers admits (Claude and Antigravity by default,
        never Codex; refused NO_CELL_PLAN with none). A plan whose usage cache is out of date
        is never assigned (refused PLANS_STALE when every plan a cell may take is). Run the
        cell on the assigned plan's provider: Opus on Claude, Neon on Antigravity.

        Args:
            issues: The issue numbers the cell takes; more than one is a package, which needs
                related_because and a cells.issuesMax that allows the count.
            branch: The cell's branch.
            route: The model route the cell runs on, e.g. opus/medium.
            thread: The T3 Code thread, when it is already known (cell-attach records it later).
            session: The foreman's own session (its T3 Code thread id), which holds the lane.
            related_because: Required with more than one issue: what the package shares, such
                as the files it edits, so one PR beats separate cells that would conflict.
            provider_instance: Optional dedicated restricted T3 Code providerInstanceId bound to
                this cell and verified at cell-attach (#4012).
            config_revision: Optional approved configuration revision bound to provider_instance.
        """

        def body() -> CommandResult[Any]:
            factory = get()
            guard = foreman.acting(factory, session, "cell-register")
            cell = cells.register(
                factory,
                issues,
                branch,
                route,
                thread,
                related_because,
                guard,
                provider_instance=provider_instance,
                config_revision=config_revision,
            )
            return success(
                {"cell": cell},
                reasoning=f"Claimed {', '.join(f'#{n}' for n in issues)} for {branch} on "
                f"{cell['plan']} until {cell['leaseUntil']}",
            )

        return await run(body)

    async def lane_status(
        limit: int | None = None, cursor: str | None = None
    ) -> CommandResult[Any]:
        """The lane's state: host, queue, held branches, cells, open events, dials, and whether
        a cell may start now, on which plan and issue.

        Args:
            limit: The most entries in each list (1 to 500, default 100).
            cursor: The nextCursor of the previous page.
        """

        def body() -> CommandResult[Any]:
            factory = get()
            lane_process.check_lane(factory)
            return success(status.lane_status(factory, limit, cursor))

        return await run(body)

    async def dial_get(key: str | None = None) -> CommandResult[Any]:
        """Read one dial's value and default, or every dial.

        Args:
            key: The dial, e.g. lane.slots; every dial when left out.
        """
        return await run(lambda: success(status.dial_get(get(), key)))

    async def dial_set(
        key: str, value: int | float | bool | str, session: str | None = None
    ) -> CommandResult[Any]:
        """Set a dial; the previous value is returned so the change can be undone.

        Args:
            key: The dial, e.g. lane.slots.
            value: The new value, within the dial's range; host.buildDir takes a directory,
                cells.providers a comma-separated list from claude, antigravity and codex.
            session: The foreman's own session; the owner, setting a dial by hand, names none.
        """
        return await run(lambda: success(status.dial_set(get(), key, value, session)))

    async def lane_enqueue(
        worktree: str,
        title: str | None = None,
        body_file: str | None = None,
        session: bool = False,
        issues: list[StrictInt] | None = None,
        part_files: list[str] | None = None,
    ) -> CommandResult[Any]:
        """Hand a reviewed, committed branch to the lane: cheap checks, then queued or held.

        Args:
            worktree: The worktree; its branch must have a registered cell unless session=True.
            title: The PR title; the previous attempt's when left out.
            body_file: The PR body file in the worktree; the previous attempt's when left out.
            session: True for an interactive ``/session`` hand-off without a registered fleet cell.
            issues: Issue numbers closed by a session PR; inferred from ``Closes #N`` when omitted.
            part_files: Ordered ``afd-findings-part`` files beside ``body_file`` for a long review
                (e.g. ``.factory/review-parts/part-1.md``, ...); ``[]`` clears prior part files.
        """

        def body() -> CommandResult[Any]:
            data = queue.enqueue(
                get(),
                worktree,
                title,
                body_file,
                session=session,
                issues=issues,
                part_files=part_files,
            )
            return success(
                data,
                reasoning=f"{data['branch']} {data['state']} at position {data['position']} "
                f"(attempt {data['attempt']})",
            )

        return await run(body)

    async def lane_wait(
        consumer: str, timeout_ms: int | None = None, session: str | None = None
    ) -> CommandResult[Any]:
        """Wait for open events this consumer has not been given. Reading never resolves them.

        Args:
            consumer: Who reads, e.g. foreman; each consumer is given an open event at most once.
            timeout_ms: How long to wait; no limit when left out (over MCP pass at most 300000).
            session: The foreman's own session (its T3 Code thread id); it holds the lane, and
                waiting keeps it.
        """

        def body() -> CommandResult[Any]:
            factory = get()
            lane_process.check_lane(factory)
            keep = foreman.waiting(factory, consumer, session, timeout_ms)
            return success(
                events.lane_wait(
                    factory,
                    consumer,
                    timeout_ms,
                    lambda: status.compact_status(factory),
                    keep,
                    foreman.wait_guard(factory, consumer, session),
                )
            )

        return await run(body)

    async def event_resolve(id: str, note: str) -> CommandResult[Any]:
        """Record a decision that answers an open event.

        Args:
            id: The event's id, e.g. ev-12, as lane-status lists it.
            note: What was decided.
        """
        return await run(lambda: success(events.event_resolve(get(), id, note)))

    async def lane_pause(reason: str | None = None) -> CommandResult[Any]:
        """Pause the lane: it starts no new validation until lane-resume.

        Args:
            reason: Why, shown in lane-status as pauseReason.
        """
        return await run(lambda: success(events.lane_pause(get(), reason)))

    async def lane_resume(reason: str | None = None) -> CommandResult[Any]:
        """Resume the lane; this answers its open lane-error events.

        Args:
            reason: What was fixed, recorded in the lane's log.
        """
        return await run(lambda: success(events.lane_resume(get(), reason)))

    async def cell_attach(
        branch: str,
        thread: str,
        worktree: str | None = None,
        provider_instance: str | None = None,
        config_revision: str | None = None,
    ) -> CommandResult[Any]:
        """Record the T3 Code thread (and optional worktree) delegate_task returned for a cell.

        Args:
            branch: The cell's branch.
            thread: The thread delegate_task returned.
            worktree: Optional path to the cell's worktree; recorded in state and marked with
                ``.factory/cell.json`` so cell hooks identify it even before branch creation or
                during rebases. The cell's own writer token, bound to its branch, is issued into
                ``.factory/cell.token`` there (the cell's ``writer`` id, or ``writerRefused``
                naming why the gateway issued none, #4365).
            provider_instance: Actual T3 Code providerInstanceId the cell launched on; verified
                against the cell's bound restricted instance before activating (#4012).
            config_revision: Approved configuration revision verified at attachment (#4012).
        """
        return await run(
            lambda: success(
                {
                    "cell": cells.attach(
                        get(),
                        branch,
                        thread,
                        worktree,
                        provider_instance=provider_instance,
                        config_revision=config_revision,
                    )
                }
            )
        )

    async def lane_drop(branch: str, reason: str, session: str | None = None) -> CommandResult[Any]:
        """Dequeue a branch, release its issues and forget its cell. A released issue goes back
        to status:planned unless another branch's live claim still holds it.

        Args:
            branch: The cell's branch; its worktree is left alone.
            reason: Why, posted on each released issue.
            session: The foreman's own session (its T3 Code thread id); the owner names none.
        """

        return await run(
            lambda: success(
                cells.drop(get(), branch, reason, foreman.acting(get(), session, "lane-drop", True))
            )
        )

    async def gate_allow(
        branch: str, reason: str, head: str, session: str | None = None
    ) -> CommandResult[Any]:
        """Record that a diagnosis found a repair's gate edit to be the right repair, for one head.

        Args:
            branch: The ejected cell's branch.
            reason: What the diagnosis found.
            session: The foreman's own session (its T3 Code thread id), which must hold the
                lane's lease now.
            head: The commit diagnosed, as the cell's GATE_EDIT_IN_REPAIR names it. A later
                commit needs a new gate-allow.
        """

        return await run(
            lambda: success(
                cells.gate_allow(
                    get(), branch, reason, foreman.leased(get(), session, "gate-allow"), head
                )
            )
        )

    async def plan_list() -> CommandResult[Any]:
        """Each plan's weekly window: share used and elapsed, room, pace (room below
        plans.ceiling per day to its reset) and whether it is above plans.ceiling. next is the
        plan cell-register would assign: the highest pace among the plans whose provider
        cells.providers admits, null when none can take a cell. A plan whose usage cache is out
        of date carries stale, saying why, and is never next."""
        return await run(lambda: success(status.plan_list(get())))

    return [
        issue_check,
        cell_register,
        lane_status,
        dial_get,
        dial_set,
        lane_enqueue,
        *_make_review_commands(get),
        lane_wait,
        event_resolve,
        lane_pause,
        lane_resume,
        cell_attach,
        lane_drop,
        *_make_priority_commands(get),
        gate_allow,
        plan_list,
        *_make_trunk_commands(get),
    ]


def _make_priority_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    run = executor()

    async def lane_prioritize(
        branch: str, reason: str, session: str | None = None
    ) -> CommandResult[Any]:
        """Move a queued or held branch to the front of the lane's queue, so it is the next one
        validated: ahead of every branch still waiting its turn, behind every branch under way
        (validating, validated, merging, or queued again with its PR open), so no validation is
        stopped and no merge order changes. A branch held queue-full is admitted there when
        lane.queueMax leaves room, else goes first among the held branches and is admitted
        there when room opens. Refuses a branch merging, under way, held for the owner, or
        already at the front.

        Args:
            branch: The queued or held branch, as lane-status lists it.
            reason: Why it goes first (the decision it serves), recorded with the move.
            session: The foreman's own session (its T3 Code thread id); the owner names none.
        """

        def body() -> CommandResult[Any]:
            guard = foreman.acting(get(), session, lane_priority.COMMAND, True)
            data = lane_priority.prioritize(get(), branch, reason, session or "owner", guard)
            return success(
                data,
                reasoning=(
                    f"{branch} moved from {data['fromList']} position {data['from']} to "
                    f"{data['toList']} position {data['to']}"
                ),
            )

        return await run(body)

    return [lane_prioritize]


def _make_review_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    run = executor()

    async def review_record(
        worktree: str,
        lanes: Annotated[list[ReviewLane], Field(min_length=1)],
        session: bool = False,
    ) -> CommandResult[Any]:
        """Record the review of the worktree's committed head through the factory gateway.

        Args:
            worktree: The reviewed worktree; its clean, committed head is what is recorded.
            lanes: Each review lane's verdict, the session's own review as lane "self" and at
                least one independent lane; a lane with an unresolved blocker is "fail".
            session: True for an interactive session, which records on its own /session route
                as its hand-off does; a cell leaves it out.
        """
        del session  # Read by factory-cell before the call, to choose the gateway route.
        rows = [lane.model_dump() for lane in lanes]

        def body() -> CommandResult[Any]:
            data = queue.record_review(get(), worktree, rows)
            return success(
                data,
                reasoning=f"Recorded a {data.get('verdict')} review of {data.get('head', '')[:12]} "
                "through the factory gateway",
            )

        return await run(body)

    return [review_record]


def _make_trunk_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    run = executor()

    async def check_plan(worktree: str) -> CommandResult[Any]:
        """Report the trunk tip, whether ``worktree`` merges cleanly onto it, and any conflicts.

        Args:
            worktree: Path to the cell's clean worktree on a branch.
        """
        return await run(lambda: success(trunk_commands.check_plan(get(), worktree)))

    async def change_get(
        change: str | None = None,
        branch: str | None = None,
        issue: StrictInt | None = None,
        commit: str | None = None,
        pr: StrictInt | None = None,
        include: list[str] | None = None,
        limit: StrictInt | None = None,
    ) -> CommandResult[Any]:
        """Read one permanent change record by change id, branch, issue, commit or pull request.

        Args:
            change: The change id, e.g. c-102.
            branch: The branch name; returns the newest change and lists older matches in others.
            issue: An issue number linked to the change.
            commit: The landed commit SHA on main.
            pr: An imported pull request number.
            include: Optional extra fields to include (e.g. ["body"]).
            limit: Maximum items per nested list (1 to 500, default 20).
        """
        return await run(
            lambda: success(
                trunk_commands.change_get(
                    get(),
                    change=change,
                    branch=branch,
                    issue=issue,
                    commit=commit,
                    pr=pr,
                    include=include,
                    limit=limit,
                )
            )
        )

    return [check_plan, change_get]
