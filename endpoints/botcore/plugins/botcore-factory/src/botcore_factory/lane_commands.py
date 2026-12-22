"""The lane's process, host and report commands, and their policies.

Made per host like ``commands``; ``build_factory_host`` serves both sets.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from afd import CommandResult, success
from botcore.host import CommandPolicy
from pydantic import StrictInt

from botcore_factory import (
    cells,
    experience,
    foreman,
    handoff,
    lane_process,
    machines,
    report,
    revert,
    scope_hold,
)
from botcore_factory.commands import GIT, GITHUB, executor
from botcore_factory.runtime import Factory

LANE_POLICIES: dict[str, CommandPolicy] = {
    # The lane process: started detached, it runs git, gh and the adapter's commands.
    "lane_start": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "lane_stop": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "lane_run": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    # Publishes this machine's record to origin.
    "lane_host_probe": CommandPolicy(("subprocess", "service"), GIT),
    "lane_host_list": CommandPolicy(("subprocess",), GIT),
    # Writes the FACTORY_LANE_HOST variable; recover rebuilds the lane state.
    "lane_host_set": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "lane_report": CommandPolicy(("inspect",)),
    # Opens revert PRs for factory-merged PRs.
    # It and cell_park can take the foreman lease, returning its token (lushly-dev/afd#2609).
    "lane_revert": CommandPolicy(("subprocess", "service", "history-write"), GIT, secret=True),
    # Completed scopes keep their claim and host occupancy.
    "cell_scope_receipt": CommandPolicy(("inspect",)),
    "cell_scope_hold": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "cell_scope_resume": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    # Parks a cell waiting on an owner decision, freeing its seat.
    "cell_park": CommandPolicy(("subprocess", "service", "history-write"), GIT, secret=True),
    # Frees the lane's foreman lease (lushly-dev/afd#1432). A live lease needs its holder's token,
    # or, with owner, a person's confirmation through MCP (lushly-dev/afd#2609); it takes the token.
    "foreman_handoff": CommandPolicy(
        ("history-write",),
        confirm=lambda args: args.get("owner") is True,
        confirm_prompt=(
            "Handing over the lane's live foreman lease without its holder's token frees the "
            "lane for another foreman; confirm the owner intends this."
        ),
        require_human=True,
        secret=True,
    ),
    # Stops counting an ejection that was not the branch's fault.
    "ejection_excuse": CommandPolicy(("history-write",)),
    # Owner approval releasing a gate-change or measure-change held head to the queue.
    "measure_approve": CommandPolicy(("history-write",)),
    # Experience review: accept/reject held UI PRs, serve local previews, list owner queue.
    "experience_accept": CommandPolicy(("history-write",)),
    "experience_reject": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "pr_preview": CommandPolicy(("subprocess",), GIT),
    "owner_queue": CommandPolicy(("subprocess",), GITHUB),
    # Remote-machine cell hand-off over origin git refs (Phase 3).
    "lane_handoff": CommandPolicy(("subprocess", "service", "history-write"), GIT),
    "lane_handoff_status": CommandPolicy(("subprocess",), GIT),
    "lane_handoff_watch": CommandPolicy(("subprocess", "history-write"), GIT),
    "lane_handoff_sync": CommandPolicy(("subprocess", "history-write"), GIT),
}


def make_lane_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    execute = executor()

    async def lane_start() -> CommandResult[Any]:
        """Start the lane on this machine, detached: it validates, merges and raises events."""
        return await execute(lambda: success(lane_process.lane_start(get())))

    async def lane_stop(force: bool = False) -> CommandResult[Any]:
        """Stop the lane; a running validation finishes first unless force.

        Args:
            force: Stop at once; validations in progress go back to the front of the queue.
        """
        return await execute(lambda: success(lane_process.lane_stop(get(), force)))

    async def lane_run(
        steps: int | None = None, readmit_event: str | None = None
    ) -> CommandResult[Any]:
        """Run the lane's loop in the foreground, for debugging the lane itself.

        Args:
            steps: Stop after this many steps; until asked to stop when left out.
            readmit_event: Run only one guarded lane step for this ejection event.
        """
        return await execute(
            lambda: success(lane_process.run_loop(get(), steps=steps, readmit_event=readmit_event))
        )

    async def lane_host_probe() -> CommandResult[Any]:
        """Publish this machine's readiness to refs/factory/hosts on origin."""
        return await execute(lambda: success(machines.probe(get())))

    async def lane_host_list() -> CommandResult[Any]:
        """The machines that published readiness: capacity, what each lacks, slot suggestion."""
        return await execute(lambda: success(machines.host_list(get())))

    async def lane_host_set(
        id: str, drain: bool = False, recover: bool = False
    ) -> CommandResult[Any]:
        """Choose the lane host for every machine (the FACTORY_LANE_HOST variable).

        Args:
            id: The machine, as lane-host-list names it.
            drain: Move at queue-empty; no new cells meanwhile.
            recover: Replace a host that went offline: rebuild the queue and claims here.
                On the current host, judge again the queue refs no entry waits on and take
                out the refused ones a recovery had to keep.
        """
        return await execute(lambda: success(machines.host_set(get(), id, drain, recover)))

    async def lane_report(run: str | None = None, compare: str | None = None) -> CommandResult[Any]:
        """A run's numbers from the lane's records, and their change from another run.

        Args:
            run: The run, e.g. run-2; the current or latest when left out.
            compare: Another run to give each number's change from.
        """
        return await execute(lambda: success(report.lane_report(get(), run, compare)))

    async def lane_revert(
        prs: list[int], reason: str, session: str | None = None
    ) -> CommandResult[Any]:
        """Revert pull requests the factory merged, opening one revert PR for each.

        Args:
            prs: Pull request numbers the factory merged (as lane-report lists them).
            reason: Why the merges are being reverted.
            session: The foreman's own session (its T3 Code thread id); the owner names none.
        """
        return await execute(
            lambda: success(
                revert.lane_revert(
                    get(), prs, reason, foreman.acting(get(), session, "lane-revert", True)
                )
            )
        )

    async def cell_park(
        branch: str, question: str, session: str | None = None
    ) -> CommandResult[Any]:
        """Park a cell waiting on an owner decision: label its issue needs:decision, post the
        question with a long claim lease, free its seat, and keep its worktree.

        Args:
            branch: The cell's branch.
            question: The decision question the owner needs to answer.
            session: The foreman's own session (its T3 Code thread id); the owner names none.
        """
        return await execute(
            lambda: success(
                cells.park(
                    get(), branch, question, foreman.acting(get(), session, "cell-park", True)
                )
            )
        )

    async def foreman_handoff(
        session: str, to: str | None = None, token: str | None = None, owner: bool = False
    ) -> CommandResult[Any]:
        """Free the lane for another foreman session: the holder's own, with its token, or once
        its lease ran out.

        Args:
            session: The session that holds the lane.
            to: A session to give the lane back to: it is no longer refused FOREMAN_STALE (the
                webhook wake's bound thread, after an interactive foreman took the lane).
            token: The foremanToken the call that took the lane returned; a live lease is not
                handed over without it.
            owner: The owner frees a live lease without its token: a person must confirm
                through an MCP client, and the command line confirms nothing.
        """
        return await execute(lambda: success(foreman.handoff(get(), session, to, token, owner)))

    async def ejection_excuse(
        branch: str, reason: str, session: str | None = None
    ) -> CommandResult[Any]:
        """Record that a cell's latest ejection was not its branch's fault (a known flake), so it
        no longer counts toward cells.maxEjections.

        Args:
            branch: The ejected cell's branch.
            reason: Why it was not the branch's fault, e.g. the flake's issue.
            session: The foreman's session (its T3 Code thread id), which must hold the
                lane's lease now.
        """

        def body() -> CommandResult[Any]:
            factory = get()
            guard = foreman.leased(factory, session, "ejection-excuse")
            return success(cells.ejection_excuse(factory, branch, reason, guard))

        return await execute(body)

    async def measure_approve(branch: str, reason: str) -> CommandResult[Any]:
        """Release a branch held for gate-change or measure-change to the queue.

        Args:
            branch: The held cell's branch.
            reason: Why the owner approves this exact head's gate or measurement change.
        """
        return await execute(lambda: success(cells.measure_approve(get(), branch, reason)))

    async def experience_accept(pr: int) -> CommandResult[Any]:
        """Accept a UI PR held by experience.hold, letting the lane merge it.

        Args:
            pr: The pull request number.
        """
        return await execute(lambda: success(experience.experience_accept(get(), pr)))

    async def experience_reject(pr: int, note: str) -> CommandResult[Any]:
        """Reject a UI experience: revert if merged, or file an issue with the note if open.

        Args:
            pr: The pull request number.
            note: What needs to change in the experience.
        """
        return await execute(lambda: success(experience.experience_reject(get(), pr, note)))

    async def pr_preview(pr: int) -> CommandResult[Any]:
        """Serve the app locally from main and from the PR's head, stopping after stopAfter.

        Args:
            pr: The pull request number handled by the factory.
        """
        return await execute(lambda: success(experience.pr_preview(get(), pr)))

    async def owner_queue() -> CommandResult[Any]:
        """List everything waiting on the owner, oldest first: decisions, operator issues,
        sign-ins, parked cells and held UI PRs (look items)."""
        return await execute(lambda: success(experience.owner_queue(get())))

    return [
        lane_start,
        lane_stop,
        lane_run,
        lane_host_probe,
        lane_host_list,
        lane_host_set,
        lane_report,
        lane_revert,
        *_make_scope_commands(get),
        cell_park,
        foreman_handoff,
        ejection_excuse,
        measure_approve,
        experience_accept,
        experience_reject,
        pr_preview,
        owner_queue,
        *_make_handoff_commands(get),
    ]


def _make_handoff_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    execute = executor()

    async def lane_handoff(
        worktree: str,
        title: str | None = None,
        body_file: str | None = None,
        session: bool = False,
        issues: list[StrictInt] | None = None,
        part_files: list[str] | None = None,
    ) -> CommandResult[Any]:
        """Hand a reviewed, committed branch from a remote machine (or interactive ``/session``)
        to the lane host.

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
            data = handoff.lane_handoff(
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
                reasoning=(
                    f"{data['branch']} sent to {data['laneHost']}'s inbox; its position is "
                    "unknown until the lane publishes a status"
                    if data["position"] is None
                    else f"{data['branch']} {data['state']} at position {data['position']} "
                    "via hand-off"
                ),
            )

        return await execute(body)

    async def lane_handoff_status(
        limit: int | None = None, cursor: str | None = None
    ) -> CommandResult[Any]:
        """Read the lane's queue, active cell count and this machine's cells from another machine.

        Args:
            limit: The most entries in each list (1 to 500, default 100).
            cursor: The nextCursor of the previous page.
        """
        return await execute(lambda: success(handoff.lane_handoff_status(get(), limit, cursor)))

    async def lane_handoff_watch(
        consumer: str, timeout_ms: int | None = None
    ) -> CommandResult[Any]:
        """Wait for open lane events belonging to this machine's cells.

        Args:
            consumer: Who reads, e.g. this machine's alias; each consumer receives an event once.
            timeout_ms: How long to wait in milliseconds; no limit when left out.
        """
        return await execute(
            lambda: success(handoff.lane_handoff_watch(get(), consumer, timeout_ms))
        )

    async def lane_handoff_sync(worktree: str) -> CommandResult[Any]:
        """Fetch the lane's copy of an ejected branch and its attempt log into the worktree.

        Args:
            worktree: The cell's worktree for the ejected branch.
        """
        return await execute(lambda: success(handoff.lane_handoff_sync(get(), worktree)))

    return [lane_handoff, lane_handoff_status, lane_handoff_watch, lane_handoff_sync]


def _make_scope_commands(get: Callable[[], Factory]) -> list[Callable[..., Any]]:
    execute = executor()

    async def cell_scope_receipt(proof: str, session: str) -> CommandResult[Any]:
        """Read the durable receipt after an uncertain transition. Never authorizes a retry.

        Args:
            proof: Exact transition reference.
            session: The current exclusive foreman.
        """
        return await execute(lambda: success(scope_hold.receipt(get(), proof, session)))

    async def cell_scope_hold(branch: str, proof: str, session: str) -> CommandResult[Any]:
        """Hold completed work. Keep its seat until recovery and protection are confirmed.

        Args:
            branch: The registered fleet branch.
            proof: A non-secret reference to independent completion and writer exclusion.
            session: The current exclusive foreman.
        """
        return await execute(
            lambda: success(scope_hold.transition(get(), branch, proof, session, resume=False))
        )

    async def cell_scope_resume(branch: str, proof: str, session: str) -> CommandResult[Any]:
        """Reacquire capacity for the same owner under fresh authority. Launch nothing.

        Args:
            branch: The held fleet branch.
            proof: A non-secret reference to new authorization naming the exact hold.
            session: The current exclusive foreman.
        """
        return await execute(
            lambda: success(scope_hold.transition(get(), branch, proof, session, resume=True))
        )

    return [cell_scope_receipt, cell_scope_hold, cell_scope_resume]
