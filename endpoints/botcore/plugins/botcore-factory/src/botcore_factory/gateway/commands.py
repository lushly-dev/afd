"""The gateway's AFD commands, the routes that serve each, and their policies.

Handlers are made per route by ``make_commands``: their names (kebab-case, as the host
serves them), signatures and docstrings are what each route's catalog publishes. Every
GitHub command takes ``repo``. Effects: reads are ``inspect``, GitHub writes ``service``,
writes to the gateway's own state ``history-write``; the ``remote-caller`` profile admits
exactly these.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from typing import Annotated, Any, Literal, Protocol

from afd import CommandResult
from botcore.host import CommandPolicy
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StringConstraints

from botcore_factory.gateway import (
    claim_recovery,
    evidence,
    issue_tree,
    maintenance,
    records,
    reservations,
    service_pr_parts,
    writers,
)
from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable
from botcore_factory.gateway.service import (
    Gateway,
    Refusal,
    guard,
    refused_by_github,
    unavailable,
)
from botcore_factory.gateway.write_gate import Key, WriteGate, in_own_thread

Sha = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{40}$")]
Repo = Annotated[str, StringConstraints(pattern=r"^[\w.-]+/[\w.-]+$")]
Name = Annotated[str, StringConstraints(min_length=1, max_length=255)]
#: One line of text, as scripts/review-record.mjs takes a lane's name, model and effort.
LaneText = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\r\n]+$"),
]
#: A machine's name: one word, no spaces or line breaks.
HostName = Annotated[str, StringConstraints(pattern=r"^\S{1,255}$")]
Instance = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{8,64}$")]
#: An ordinary claim attempt's id, which the gateway made.
ClaimAttempt = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
#: An issue's number.
Number = Annotated[int, Field(ge=1)]
#: A strictly positive integer (never coercing JSON booleans).
StrictPositiveInt = Annotated[StrictInt, Field(ge=1)]
#: Exact scope bound to a pre-start issue reservation (lowercase canonical identifier).
ReservationScope = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9:_-]{0,63}$")]
#: Strictly typed receipt version (must be integer 1; rejects bool True and float 1.0).
StrictReceiptVersion = Annotated[StrictInt, Field(ge=1, le=1)]
#: Hex-encoded HMAC-SHA256 signature on a reservation receipt.
ReceiptSignature = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
#: Fresh unpredictable caller challenge binding a single reservation admission verification (#5019).
AdmissionChallenge = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{32,128}$")]
#: Exact trimmed selection revision identifier bound to a pre-start issue reservation (#5019).
ReservationRevision = Annotated[
    str, StringConstraints(min_length=1, max_length=128, pattern=r"^\S(?:.*\S)?$")
]
#: Canonical comma-separated ascending positive issue list bound to a reservation (#5019).
ReservationMembership = Annotated[
    str, StringConstraints(max_length=512, pattern=r"^[1-9][0-9]*(?:,[1-9][0-9]*)*$")
]


class Holder(BaseModel):
    """Who holds a claim: a branch and the machine it is worked on."""

    model_config = ConfigDict(extra="forbid")
    branch: Name
    machine: Name


class ClaimCaller(BaseModel):
    """The token that asked for an unresolved claim, as ``issue-claim-pending`` answers it."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    actor: Name
    route: Literal["session", "foreman", "lane", "owner"]
    token_id: Name | None = Field(default=None, alias="tokenId")


class WalkthroughPilot(BaseModel):
    """What an authorized pilot's runner saw, which GitHub's API does not answer (#5456)."""

    model_config = ConfigDict(extra="forbid")
    #: The publisher's own: GitHub's saves the document and still exits nonzero on a lost clip.
    exit_status: Annotated[StrictInt, Field(ge=0, le=255)]
    #: The login whose credential uploaded the clip.
    uploaded_by: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{1,100}(\[bot\])?$")]
    #: The clip the document must carry.
    video: Annotated[
        str,
        StringConstraints(
            pattern=r"^https://github\.com/user-attachments/assets/[0-9a-f]{8}(-[0-9a-f]{4}){3}"
            r"-[0-9a-f]{12}$"
        ),
    ]
    #: The check the uploaded clip passed, or failed; a download alone is none.
    verified: Literal["none", "failed", "playback", "full-decode"]


class WalkthroughCheck(BaseModel):
    """A check of the App's support for a pull request's video; it publishes nothing."""

    model_config = ConfigDict(extra="forbid")
    pr: Number
    pilot: WalkthroughPilot | None = None


class ReservationHolder(BaseModel):
    """Authenticated holder bound to a pre-start issue reservation."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    actor: Name
    route: Literal["foreman", "session", "owner"]
    token_id: Name | None = Field(default=None, alias="tokenId")


class ReservationReceipt(BaseModel):
    """Authenticated receipt issued by issue-reserve and verified at admission."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    version: StrictReceiptVersion
    id: Name
    repo: Repo
    number: StrictPositiveInt
    scope: ReservationScope
    holder: ReservationHolder
    generation: StrictPositiveInt
    issued_at: Name = Field(alias="issuedAt")
    expires_at: Name = Field(alias="expiresAt")
    signature: ReceiptSignature
    revision: ReservationRevision | None = None
    membership: ReservationMembership | None = None


class ReviewLane(BaseModel):
    """One review lane's verdict on a head."""

    model_config = ConfigDict(extra="forbid")
    lane: LaneText
    model: LaneText
    effort: LaneText
    verdict: Literal["pass", "fail"]
    fixed: int = Field(0, ge=0)
    deferred: int = Field(0, ge=0)


READS = (
    "gateway-status",
    "issue-get",
    "comment-list",
    "claim-list",
    "pr-status",
    "review-get",
    "issue-reservation-get",
    "issue-reservation-verify",
)
CLAIMS = ("issue-claim", "issue-release")
RESERVATIONS = ("issue-reserve", "issue-reservation-release")
#: The operator's recovery of a claim GitHub never recorded (#5501), on the owner route only.
RECOVERY = ("issue-claim-pending", "issue-claim-recover")
#: What each route serves. The foreman has no push, merge or validation, only pr-dequeue to take
#: a pull request out of the merge queue (#4047); a cell pushes only its queue ref, records its
#: review and files its follow-up issues (#4043). The lane also has pr-dequeue, to take out the
#: pull request a repository's attribution hook names, bound to the head it judged (#4362).
ROUTES: dict[str, tuple[str, ...]] = {
    "cell": (
        *READS,
        "branch-push",
        "ref-publish",
        "review-record",
        "issue-create",
        "evidence-publish",
    ),
    # A session hands its branch to the lane through its queue and inbox refs, as a cell does.
    # ref-publish and ref-delete also carry this machine's host record (#3851).
    # It records its review for the lane to read, as a cell does (G2).
    "session": (
        *READS,
        *CLAIMS,
        *RESERVATIONS,
        "branch-push",
        "ref-publish",
        "ref-delete",
        "review-record",
        "evidence-publish",
        "writer-issue",
        "writer-revoke",
        "writer-list",
    ),
    "foreman": (
        *READS,
        *CLAIMS,
        *RESERVATIONS,
        "issue-label",
        "issue-set",
        "issue-state",
        "issue-comment",
        "issue-create",
        "ref-publish",
        "ref-delete",
        "pr-dequeue",
        "pr-revert",
        "variable-set",
        "gateway-audit",
        "gateway-wait",
        "writer-issue",
        "writer-revoke",
        "writer-list",
    ),
    "lane": (
        *READS,
        *CLAIMS,
        "issue-comment",
        "issue-create",
        "branch-push",
        "ref-publish",
        "ref-delete",
        "pr-open",
        "pr-review-parts",
        "verification-record",
        "pr-merge",
        "pr-dequeue",
        "pr-revert",
        "workflow-rerun",
        "gateway-wait",
        "lane-heartbeat",
        "writer-revoke",
        "writer-list",
    ),
}
# The owner has evidence-publish (#3963) and the cell's follow-up filing through the cell route.
ROUTES["owner"] = tuple(
    dict.fromkeys([*ROUTES["foreman"], *ROUTES["lane"], *ROUTES["cell"], *RECOVERY])
)
#: A lane's health report only. A lane runs queued branches' own code as its own process, so
#: any token it holds can be read by that code: this route's token cannot push, merge or claim.
ROUTES["heartbeat"] = ("gateway-status", "lane-heartbeat")

_READ = CommandPolicy(("inspect",))
_WRITE = CommandPolicy(("service", "history-write"))
POLICIES: dict[str, CommandPolicy] = {
    **{name: _READ for name in (*READS, "gateway-audit")},
    **{
        name: _WRITE
        for name in records.WRITE_COMMANDS
        if name
        not in (
            "writer-issue",
            "writer-revoke",
            "issue-reserve",
            "issue-reservation-release",
            "issue-claim-recover",
        )
    },
    # Writer tokens live in the gateway's own token store; nothing reaches GitHub (#4365).
    "writer-issue": CommandPolicy(("history-write",)),
    "writer-revoke": CommandPolicy(("history-write",)),
    "writer-list": _READ,
    # Pre-start reservations inspect live GitHub ownership and write only gateway state (#4976).
    "issue-reserve": CommandPolicy(("inspect", "history-write")),
    "issue-reservation-release": CommandPolicy(("history-write",)),
    # The operator's recovery reads GitHub and writes only gateway state (#5501).
    "issue-claim-pending": _READ,
    "issue-claim-recover": CommandPolicy(("inspect", "history-write")),
    # Marks events delivered to its consumer.
    "gateway-wait": CommandPolicy(("history-write",)),
    # Keeps the lane's own report; nothing reaches GitHub.
    "lane-heartbeat": CommandPolicy(("history-write",)),
}
#: The commands gateway-status reports as this route's writes.
WRITES = records.WRITE_COMMANDS


def _raise(exc: Exception) -> CommandResult[Any]:
    raise exc


async def _run(
    body: Callable[[], CommandResult[Any]], *, own_thread: bool = False
) -> CommandResult[Any]:
    def checked() -> CommandResult[Any]:
        writers.check_scope()
        return body()

    # GitHub calls block; a thread keeps an HTTP or MCP host's event loop free. A write gets a
    # thread of its own, so one waiting at the gate holds no worker a later claim needs (#5373).
    if own_thread:
        return await in_own_thread(guard, checked)
    return await asyncio.to_thread(guard, checked)


class _Write(Protocol):
    def __call__(
        self,
        body: Callable[[], CommandResult[Any]],
        keys: Iterable[Key] | None = None,
        *,
        short: bool = False,
    ) -> Awaitable[CommandResult[Any]]: ...


def _writer(get: Callable[[], Gateway]) -> _Write:
    """Run a write under the gateway's one lock: read, decide and write as one step.

    A write that passes ``keys`` (the issues or dedupe key it alone may change) may overlap
    other keyed writes' GitHub calls when ``writeOverlap`` is above 1; its reads, decisions and
    records still run one at a time under the lock (``write_gate``, #5373). ``short`` marks a
    claim or release, which may take the place kept from filings. Without ``keys`` a write runs
    alone, as every write did before."""

    async def write(
        body: Callable[[], CommandResult[Any]],
        keys: Iterable[Key] | None = None,
        *,
        short: bool = False,
    ) -> CommandResult[Any]:
        def locked() -> CommandResult[Any]:
            gateway = get()
            gate = gateway.state.write_gate(gateway.config.write_overlap)
            keyed = keys is not None and gate.limit > 1
            # An update's hold refuses the write before it reads anything (#5040); one admitted
            # here counts as in flight until it returns, so the update waits for it.
            try:
                with gateway.state.maintenance.admit():
                    return admitted(gateway, gate, keyed)
            except maintenance.Held as held:
                return maintenance.held_result(held.hold)

        def admitted(gateway: Gateway, gate: WriteGate, keyed: bool) -> CommandResult[Any]:
            with gate.admit(keys if keyed else None, short=short):
                if not keyed:
                    with gateway.state.lock:
                        writers.check_retained_writer(gateway)
                        return body()
                with gateway.state.lock.overlap():
                    writers.check_retained_writer(gateway)
                    return body()

        return await _run(locked, own_thread=True)

    return write


def _issue_keys(repo: str, numbers: Iterable[int]) -> list[Key]:
    return [(repo, "issue", str(number)) for number in sorted(set(numbers))]


def _reads_claims_and_issues(route: str, get: Callable[[], Gateway], host: str) -> dict[str, Any]:
    run, write = _run, _writer(get)

    async def gateway_status() -> CommandResult[Any]:
        """Report this route's host, its write commands, the bot identity, repositories,
        rate limit (REST and GraphQL), credential ages, journal and each repository's lane."""
        writes = sorted(name for name in ROUTES[route] if name in WRITES)
        return await run(lambda: get().status(host, writes))

    async def issue_get(repo: Repo, number: int) -> CommandResult[Any]:
        """Read an issue: typed facts, its claim, and its body labelled as content.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
        """
        return await run(lambda: get().issue_get(repo, number))

    async def comment_list(
        repo: Repo,
        number: int,
        limit: Annotated[int, Field(ge=1, le=100)] = 50,
        cursor: str | None = None,
    ) -> CommandResult[Any]:
        """Read an issue's comments in pages, each labelled as content.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
            limit: Comments per page (1 to 100, default 50).
            cursor: The nextCursor of the previous page.
        """
        return await run(lambda: get().comment_list(repo, number, limit, cursor))

    async def claim_list(repo: Repo, stale: bool | None = None) -> CommandResult[Any]:
        """List the claims GitHub records, rebuilt from the bot's comments.

        Args:
            repo: owner/name of a repository this gateway serves.
            stale: Only lapsed claims (true) or only live ones (false); all when left out.
        """
        return await run(lambda: get().claim_list(repo, stale))

    async def pr_status(repo: Repo, number: int) -> CommandResult[Any]:
        """Read where a pull request stands, settled: merged, closed or open, mergeability,
        the required check and, where main has a merge queue, its place in it.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The pull request number.
        """
        return await run(lambda: get().pr_status(repo, number))

    async def issue_claim(
        repo: Repo,
        numbers: Annotated[list[int], Field(min_length=1, max_length=20)],
        holder: Holder,
        lease_hours: Annotated[float, Field(gt=0, le=168)] | None = None,
        attempt: Name | None = None,
        reservation: ReservationReceipt | None = None,
    ) -> CommandResult[Any]:
        """Claim issues for a holder, all or none; claiming again as the same holder renews.

        Args:
            repo: owner/name of a repository this gateway serves.
            numbers: The issues to claim together.
            holder: The branch and machine that hold them.
            lease_hours: How long the lease lasts (default 24).
            attempt: Pre-authorized single-use attempt for a reserved transition.
            reservation: Matching holder-bound receipt. Cannot authorize a claim alone.
        """
        # A reserved transition settles a reservation slot and runs alone; an ordinary claim
        # holds only its issues.
        ordinary = attempt is None and reservation is None
        return await write(
            lambda: get().issue_claim(
                repo,
                numbers,
                holder.model_dump(),
                lease_hours,
                attempt,
                reservation.model_dump(by_alias=True, exclude_none=True) if reservation else None,
            ),
            _issue_keys(repo, numbers) if ordinary else None,
            short=True,
        )

    async def issue_release(
        repo: Repo, number: int, holder: Holder, reason: Name
    ) -> CommandResult[Any]:
        """Release a claim the holder holds; a retry of a done release changes nothing.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue.
            holder: The branch and machine releasing it.
            reason: Why, posted with the release.
        """
        return await write(
            lambda: get().issue_release(repo, number, holder.model_dump(), reason, False),
            _issue_keys(repo, [number]),
            short=True,
        )

    async def issue_release_owner(
        repo: Repo, number: int, holder: Holder, reason: Name, force: bool = False
    ) -> CommandResult[Any]:
        """Release a claim; with force, the owner frees an issue whoever holds it.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue.
            holder: The branch and machine releasing it.
            reason: Why, posted with the release.
            force: Release it whoever holds it (owner only).
        """
        return await write(
            lambda: get().issue_release(repo, number, holder.model_dump(), reason, force),
            _issue_keys(repo, [number]),
            short=True,
        )

    async def issue_label(
        repo: Repo, number: int, add: list[str] | None = None, remove: list[str] | None = None
    ) -> CommandResult[Any]:
        """Add or remove labels the repository defines; returns the labels before and after.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue or pull request.
            add: Labels to add.
            remove: Labels to remove.
        """
        return await write(lambda: get().issue_label(repo, number, add or [], remove or []))

    async def issue_comment(
        repo: Repo, number: int, body: str, dedupe_key: Name | None = None
    ) -> CommandResult[Any]:
        """Comment on an issue once: a retry with the same dedupe_key finds the comment.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue.
            body: The comment, inline (at most 64 KiB), checked for secrets.
            dedupe_key: A key you choose; the same key never posts twice.
        """
        return await write(lambda: get().issue_comment(repo, number, body, dedupe_key))

    async def issue_create(  # noqa: PLR0913 - the command's inputs
        repo: Repo,
        title: Name,
        body: str,
        labels: list[str] | None = None,
        type: Name | None = None,
        parent: Number | None = None,
        dedupe_key: Name | None = None,
    ) -> CommandResult[Any]:
        """File an issue once, with an optional type and parent.

        An open issue filed with the same dedupe_key is returned instead, given whichever of
        the type and parent it still lacks. On the cell route it files only a follow-up: a
        dedupe_key, and a parent or the needs:repro label, are required.

        Args:
            repo: owner/name of a repository this gateway serves.
            title: The title.
            body: The body, inline (at most 64 KiB), checked for secrets.
            labels: Labels the repository defines.
            type: An issue type the organization defines, by name (Epic, Task).
            parent: An issue in this repository; the new issue is filed as its sub-issue.
            dedupe_key: A key you choose; the same key never files twice. A key starting
                "cell:" is a cell's: other routes are refused it (VALIDATION_ERROR).
        """
        return await write(
            lambda: issue_tree.issue_create(
                get(),
                repo,
                title,
                body,
                labels or [],
                dedupe_key,
                type,
                parent,
                follow_up_only=route == "cell",
            ),
            # Two filings under one dedupe_key run in turn, so the second finds the first. A
            # filing without one changes no issue another write holds.
            [(repo, "dedupe", dedupe_key)] if dedupe_key else [],
        )

    async def issue_state(
        repo: Repo,
        number: Number,
        state: Literal["open", "closed"],
        reason: Literal["completed", "not_planned", "duplicate"] | None = None,
    ) -> CommandResult[Any]:
        """Close or reopen an issue, never a pull request; returns the state before and after.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue.
            state: closed or open.
            reason: Why it closes (completed, not_planned or duplicate); required to close,
                refused with open.
        """
        return await write(lambda: issue_tree.issue_state(get(), repo, number, state, reason))

    async def issue_set(
        repo: Repo,
        number: Number,
        type: Name | None = issue_tree.KEEP,
        parent: Number | None = issue_tree.KEEP,
        assignees: list[Name] | None = issue_tree.KEEP,
        add_assignees: list[Name] | None = issue_tree.KEEP,
    ) -> CommandResult[Any]:
        """Change or clear an issue's type, parent or assignees; returns before and after.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue.
            type: An issue type the organization defines, by name; null clears it. Left out,
                the type is unchanged.
            parent: An issue in this repository, which replaces any parent it has; null
                detaches it. Left out, the parent is unchanged.
            assignees: Logins to replace assignees with (``@me`` resolves to the repository
                owner); empty or null clears assignees. Left out, assignees are unchanged.
            add_assignees: Logins to add without removing existing assignees (``@me`` resolves
                to the repository owner). Uses GitHub's additive assignees endpoint.
        """
        return await write(
            lambda: issue_tree.issue_set(
                get(), repo, number, type, parent, assignees, add_assignees
            )
        )

    return {
        "gateway-status": gateway_status,
        "issue-get": issue_get,
        "comment-list": comment_list,
        "claim-list": claim_list,
        "pr-status": pr_status,
        "issue-claim": issue_claim,
        "issue-release": issue_release_owner if route == "owner" else issue_release,
        "issue-label": issue_label,
        "issue-set": issue_set,
        "issue-state": issue_state,
        "issue-comment": issue_comment,
        "issue-create": issue_create,
    }


def _lane_and_records(get: Callable[[], Gateway]) -> dict[str, Any]:
    run, write = _run, _writer(get)

    async def branch_push(
        repo: Repo,
        ref: Name,
        head: Sha,
        bundle: Name,
        expected_head: Sha | None = None,
    ) -> CommandResult[Any]:
        """Push one ref from an uploaded git bundle; cells and sessions push only
        refs/factory/queue/<branch>, which hands the branch to the lane.

        Upload the bundle first (POST /uploads on this route returns its id, valid an hour).
        Every commit the push adds must be authored by the owner; an agent that helped is an
        Assisted-by trailer. A non-fast-forward to refs/heads/<branch> is refused, except
        that the lane replaces a branch left at its own or the owner's closed pull request's
        head when none is open.

        Args:
            repo: owner/name of a repository this gateway serves.
            ref: The full ref, refs/heads/<branch> or refs/factory/queue/<branch>.
            head: The full 40-character SHA to push; the bundle must contain it.
            bundle: The upload id.
            expected_head: Optional lease SHA for the lane's folded repair push to
                refs/heads/<branch> (refused HEAD_MOVED if origin moved from it).
        """
        return await write(lambda: get().branch_push(repo, ref, head, bundle, expected_head))

    async def ref_publish(
        repo: Repo,
        ref: Name,
        files: dict[str, str],
        message: Name,
    ) -> CommandResult[Any]:
        """Publish validated factory handoff metadata files to a caller-scoped refs/factory/* ref.

        Cells and sessions may publish only refs/factory/inbox/<id> (request.json); the lane and
        owner may also publish refs/factory/handoff/status (status.json) and
        refs/factory/handoff/ejected/<branch> (ejection.json, attempt.log). A session, the
        foreman, the lane and the owner publish this machine's readiness record to
        refs/factory/hosts/<alias> (host.json, whose id is the alias); another machine's record
        is refused FORBIDDEN, except to the owner.

        Args:
            repo: owner/name of a repository this gateway serves.
            ref: The full factory handoff metadata ref.
            files: Map of flat file names to UTF-8 text contents (checked for secrets and size).
            message: Commit message for the metadata commit.
        """
        return await write(lambda: get().ref_publish(repo, ref, files, message))

    async def evidence_publish(  # noqa: PLR0913 - the command's inputs
        repo: Repo,
        number: Number,
        holder: Holder,
        head: Sha,
        bundle: Name | None = None,
        expected_head: Sha | None = None,
        check_walkthrough: WalkthroughCheck | None = None,
    ) -> CommandResult[Any]:
        """Publish an issue's UX captures to refs/evidence/issue-<number> from an upload.

        Commit the capture folder on the ref's current tip (an orphan root when it is absent):
        flat .png, .jpg, .jpeg, .webp and .gif files (each at most 5 MiB, 20 MiB in all) and an
        optional README.md. Bundle it, POST it to /uploads on this route, and pass the id. Only
        the holder of the issue's claim publishes; a recapture keeps earlier commits reachable.

        It publishes no video. check_walkthrough instead reports, without writing, whether the
        installed App can: artifact read, document publication and native attachment apart.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue the captures are for.
            holder: The branch and machine holding the issue's claim.
            head: The capture commit; with check_walkthrough, the pull request head you tested.
            bundle: The upload id POST /uploads returned; required to publish.
            expected_head: The ref's tip you committed on; refused HEAD_MOVED if it moved.
            check_walkthrough: Check only: your branch's open pull request and, after an
                authorized pilot, its receipt. Takes no bundle.
        """
        walkthrough = None if check_walkthrough is None else check_walkthrough.model_dump()
        # A check only reads: it holds up no write, and an update's hold does not refuse it.
        return await (write if walkthrough is None else run)(
            lambda: evidence.evidence_publish(
                get(), repo, number, holder.model_dump(), head, bundle, expected_head, walkthrough
            )
        )

    async def ref_delete(
        repo: Repo,
        ref: Name,
        expected_head: Sha | None = None,
    ) -> CommandResult[Any]:
        """Delete a caller-scoped factory scratch ref (queue, inbox, or handoff ejection/branch),
        or this machine's own host record (refs/factory/hosts/<alias>).

        Deleting refs/factory/queue/<branch> requires expected_head so a newer queued commit is
        never clobbered. Never deletes refs/heads/* or tags.

        Args:
            repo: owner/name of a repository this gateway serves.
            ref: The full factory scratch ref to delete.
            expected_head: Required lease SHA for refs/factory/queue/*; optional elsewhere.
        """
        return await write(lambda: get().ref_delete(repo, ref, expected_head))

    async def pr_open(
        repo: Repo,
        branch: Name,
        title: Name,
        body: str,
        closes: list[int] | None = None,
        base: Name = "main",
        draft: bool = False,
    ) -> CommandResult[Any]:
        """Open the branch's pull request, or update the open one; the gateway writes the
        closing lines.

        Args:
            repo: owner/name of a repository this gateway serves.
            branch: The pushed branch.
            title: The title.
            body: The body, without closing keywords, checked for secrets.
            closes: The issues it closes.
            base: The target base branch (defaults to ``main``).
            draft: Open a new pull request as a draft (passing ``false`` on an existing draft
                marks it ready for review).
        """
        return await write(
            lambda: get().pr_open(repo, branch, title, body, closes or [], base, draft=draft)
        )

    async def verification_record(
        repo: Repo, head: Sha, result: Literal["passed", "failed"], summary: str
    ) -> CommandResult[Any]:
        """Record the lane's validation of a head, published as the factory/verification check.

        Args:
            repo: owner/name of a repository this gateway serves.
            head: The full SHA the lane validated.
            result: passed or failed.
            summary: What ran, checked for secrets.
        """
        return await write(lambda: get().verification_record(repo, head, result, summary))

    async def pr_merge(
        repo: Repo,
        number: int,
        head: Sha,
        cancel: bool = False,
        enqueue_only: bool = False,
        allowed_closes: list[int] | None = None,
    ) -> CommandResult[Any]:
        """Merge a pull request at the head the lane validated, at once or by auto-merge bound
        to that head, by the repository's merge method; cancel turns auto-merge off. Where main
        has a merge queue the pull request is queued instead (state queued, with mergeQueue),
        and cancel takes it out of the queue.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The pull request.
            head: The full SHA to merge; any other head is refused.
            cancel: Turn auto-merge off instead, as the lane does when it ejects a branch.
            enqueue_only: Behind a merge queue, enqueue only when the required check has passed
                and never enable auto-merge (refuses CHECKS_NOT_PASSED if checks are pending).
            allowed_closes: Optional list of same-repository issue numbers this merge may close;
                refuses UNLISTED_CLOSING_REF if the PR links any other issue.
        """
        return await write(
            lambda: get().pr_merge(
                repo,
                number,
                head,
                cancel,
                enqueue_only=enqueue_only,
                allowed_closes=allowed_closes,
            )
        )

    async def pr_dequeue(repo: Repo, number: Number, head: Sha) -> CommandResult[Any]:
        """Take a pull request out of the merge queue, or turn its auto-merge off while it
        waits to enter; never merges or queues. Answers what GitHub then shows, with dequeued
        saying whether it left the queue (STILL_QUEUED if it is still set to merge).

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The pull request.
            head: The full SHA you read with pr-status; any other head is HEAD_MOVED.
        """
        return await write(lambda: get().pr_dequeue(repo, number, head))

    async def pr_revert(
        repo: Repo, numbers: Annotated[list[int], Field(min_length=1, max_length=10)], reason: str
    ) -> CommandResult[Any]:
        """Open a revert pull request for each merged pull request, or return the open one.

        Args:
            repo: owner/name of a repository this gateway serves.
            numbers: The merged pull requests to revert.
            reason: Why, written into each revert's body.
        """
        return await write(lambda: get().pr_revert(repo, numbers, reason))

    async def workflow_rerun(
        repo: Repo,
        number: StrictPositiveInt,
        head: Sha,
        run_ids: Annotated[list[StrictPositiveInt], Field(min_length=1, max_length=50)],
    ) -> CommandResult[Any]:
        """Re-run cancelled pull_request workflows on an open bot-authored PR's current head.

        Restricted to the lane and owner routes; validates PR state, bot authorship, exact head,
        and run eligibility before posting any re-run. Already-live runs are skipped so retries
        are idempotent.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The open bot-authored pull request.
            head: The full 40-character SHA of the pull request's current head.
            run_ids: Workflow run IDs to re-run, in order (cancelled siblings before target).
        """
        return await write(lambda: get().workflow_rerun(repo, number, head, run_ids))

    async def variable_set(repo: Repo, name: Name, value: str) -> CommandResult[Any]:
        """Set a repository variable the gateway is allowed to set (FACTORY_LANE_HOST).

        Args:
            repo: owner/name of a repository this gateway serves.
            name: The variable.
            value: Its value, checked for secrets.
        """
        return await write(lambda: get().variable_set(repo, name, value))

    async def gateway_audit(
        repo: Repo,
        issue: int | None = None,
        pr: int | None = None,
        since: str | None = None,
        actor: str | None = None,
        limit: Annotated[int, Field(ge=1, le=200)] = 50,
        cursor: str | None = None,
    ) -> CommandResult[Any]:
        """List the gateway's writes with the caller that made each and every target it wrote,
        and writes to factory work that did not come through the gateway (outside), with what
        outside does not compare (notCovered) and, when GitHub's feeds cut the window, the time
        from which outside is whole (outsideFrom).

        Args:
            repo: owner/name of a repository this gateway serves.
            issue: Only this issue.
            pr: Only this pull request.
            since: Only from this ISO 8601 time.
            actor: Only this caller id.
            limit: Entries per page (default 50).
            cursor: The nextCursor of the previous page.
        """
        filters = {"issue": issue, "pr": pr, "since": since, "actor": actor}
        return await run(lambda: records.gateway_audit(get(), repo, filters, limit, cursor))

    async def review_record(
        repo: Repo,
        branch: Name,
        head: Sha,
        lanes: Annotated[list[ReviewLane], Field(min_length=1)],
        base: Sha | None = None,
    ) -> CommandResult[Any]:
        """Record review lanes' verdicts for a head; recording the same head replaces it.

        Args:
            repo: owner/name of a repository this gateway serves.
            branch: The reviewed branch.
            head: The full SHA the lanes reviewed.
            lanes: Each lane's verdict.
            base: The full SHA the reviewed diff began at (git diff base head), kept and returned
                by review-get so a reader need not trust a base it is handed.
        """
        rows = [lane.model_dump() for lane in lanes]
        return await write(lambda: records.review_record(get(), repo, branch, head, rows, base))

    async def review_get(repo: Repo, head: Sha) -> CommandResult[Any]:
        """Read the review recorded for an exact head.

        Args:
            repo: owner/name of a repository this gateway serves.
            head: The full SHA.
        """
        return await run(lambda: records.review_get(get(), repo, head))

    async def gateway_wait(
        repo: Repo,
        consumer: Name,
        kinds: list[str] | None = None,
        timeout_ms: Annotated[int, Field(ge=0, le=300_000)] = 30_000,
        peek: bool = False,
        ack_ids: list[str] | None = None,
        target: str | None = None,
    ) -> CommandResult[Any]:
        """Return events this consumer has not seen, waiting up to timeout_ms for one.

        Args:
            repo: owner/name of a repository this gateway serves.
            consumer: The reader's name; each event reaches each consumer once.
            kinds: Only these kinds (pr-merged, checks-passed, checks-failed, checks-stalled,
                owner-commented, outside-write).
            timeout_ms: Most milliseconds to wait (at most 300000).
            peek: When true, return unseen events without advancing the consumer's cursor.
            ack_ids: Event IDs to mark delivered for this consumer after durable ingestion.
            target: Optional target filter (for example ``pr#45``) applied before check reads and
                cursor updates.
        """
        try:
            writers.check_scope()  # It runs outside _run, which checks every other command.
            return await records.gateway_wait(
                get(),
                repo,
                consumer,
                kinds,
                timeout_ms,
                peek=peek,
                ack_ids=ack_ids,
                target=target,
            )
        except Refusal as refusal:
            return refusal.result
        except GitHubUnavailable as exc:
            return unavailable(exc)
        except GitHubRefused as exc:
            return refused_by_github(exc)

    async def lane_heartbeat(
        repo: Repo,
        host: HostName,
        running: bool,
        queued: Annotated[int, Field(ge=0)],
        last_merge_at: str | None = None,
    ) -> CommandResult[Any]:
        """Report the lane's own state from its loop, so gateway-status shows a lane that
        stopped reporting as not running.

        Args:
            repo: owner/name of a repository this gateway serves.
            host: The machine the lane runs on.
            running: Whether the lane's loop is running (false once it is asked to stop).
            queued: Branches waiting in the lane's queue.
            last_merge_at: When the lane last merged, ISO 8601; left out before its first merge.
        """
        # The lane's own report: it changes only gateway state and makes no GitHub call, so it
        # holds no key and never puts claims back behind in-flight filings (#5373).
        return await write(
            lambda: get().lane_heartbeat(repo, host, running, queued, last_merge_at),
            [],
            short=True,
        )

    return {
        "branch-push": branch_push,
        "ref-publish": ref_publish,
        "evidence-publish": evidence_publish,
        "ref-delete": ref_delete,
        "pr-open": pr_open,
        "verification-record": verification_record,
        "pr-merge": pr_merge,
        "pr-dequeue": pr_dequeue,
        "pr-revert": pr_revert,
        "workflow-rerun": workflow_rerun,
        "variable-set": variable_set,
        "gateway-audit": gateway_audit,
        "review-record": review_record,
        "review-get": review_get,
        "gateway-wait": gateway_wait,
        "lane-heartbeat": lane_heartbeat,
    }


def _writer_commands(get: Callable[[], Gateway]) -> dict[str, Any]:
    """writer-issue, writer-revoke and writer-list (#4365)."""
    run, write = _run, _writer(get)

    async def writer_issue(
        repo: Repo, branch: Name, instance: Instance | None = None
    ) -> CommandResult[Any]:
        """Issue a writer token bound to one branch: a cell's from the foreman, a session's own
        from a session (#4365). Its machine is the one this caller's token names. Shown once.

        Only the maker of the branch's live claim issues (or anyone, when nobody claims it);
        while a writer is active only its issuer issues again, which replaces it. Sessions on
        one machine share its token, so a session names its instance: another instance's
        active writer is WRITER_ACTIVE, never replaced (#4829).

        Args:
            repo: owner/name of a repository this gateway serves.
            branch: The branch the writer will push to its queue ref and record reviews of.
            instance: The calling session's own id, one per worktree, kept by its client.
        """
        return await write(lambda: writers.writer_issue(get(), repo, branch, instance))

    async def writer_revoke(writer_id: Name) -> CommandResult[Any]:
        """Revoke a writer token: the foreman or a session its own, the lane and the owner any.
        The operator's own tokens are revoked only with factory-gateway-admin.

        Args:
            writer_id: The writer's id, as writer-issue or writer-list gives it.
        """
        return await write(lambda: writers.writer_revoke(get(), writer_id))

    async def writer_list(repo: Repo, branch: Name | None = None) -> CommandResult[Any]:
        """List writer tokens, active and lapsed or revoked, never a token.

        Args:
            repo: owner/name of a repository this gateway serves.
            branch: Only this branch's writers.
        """
        return await run(lambda: writers.writer_list(get(), repo, branch))

    return {
        "writer-issue": writer_issue,
        "writer-revoke": writer_revoke,
        "writer-list": writer_list,
    }


def _reservation_commands(route: str, get: Callable[[], Gateway]) -> dict[str, Any]:
    """issue-reserve, issue-reservation-get, issue-reservation-verify and release (#4976)."""
    run, write = _run, _writer(get)

    async def issue_reserve(
        repo: Repo,
        number: StrictPositiveInt,
        scope: ReservationScope,
        ttl_seconds: Annotated[StrictInt, Field(ge=1, le=86_400)] | None = None,
        revision: ReservationRevision | None = None,
        membership: ReservationMembership | None = None,
    ) -> CommandResult[Any]:
        """Atomically reserve one repository issue for an exact scope before work starts.

        Never claims the issue, adds status:in-progress, creates a lane entry, or writes to GitHub.
        An identical retry by the same authenticated holder for the same scope returns the same
        reservation without extending its lifetime.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The single issue number to reserve.
            scope: Exact lowercase scope identifier (such as proposal or implementation).
            ttl_seconds: Optional lifetime in seconds (bounded by reservations.maxTtlSeconds).
            revision: Optional trimmed selection revision identifier bound to the reservation.
            membership: Optional canonical ascending comma-separated issue list containing number.
        """
        return await write(
            lambda: reservations.issue_reserve(
                get(), repo, number, scope, ttl_seconds, revision, membership
            )
        )

    async def issue_reservation_get(
        repo: Repo,
        number: StrictPositiveInt,
        max_evidence_age_seconds: Annotated[StrictInt, Field(ge=1, le=300)] | None = None,
    ) -> CommandResult[Any]:
        """Authoritatively read the current reservation and live GitHub ownership of an issue.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
            max_evidence_age_seconds: Optional freshness ceiling for upstream ownership evidence.
        """
        return await run(
            lambda: reservations.issue_reservation_get(
                get(), repo, number, max_evidence_age_seconds
            )
        )

    async def issue_reservation_verify(  # noqa: PLR0913 - admission verification command inputs
        repo: Repo,
        number: StrictPositiveInt,
        scope: ReservationScope,
        receipt: ReservationReceipt,
        expected_holder: ReservationHolder | None = None,
        max_evidence_age_seconds: Annotated[StrictInt, Field(ge=1, le=300)] | None = None,
        challenge: AdmissionChallenge | None = None,
        revision: ReservationRevision | None = None,
        membership: ReservationMembership | None = None,
    ) -> CommandResult[Any]:
        """Verify an authenticated reservation receipt against current state and live ownership.

        Rejects tampered receipts, mismatched repository/issue/scope/holder, stale generations,
        expired reservations, changed or conflicting ownership, and stale or uncertain evidence.
        When ``challenge`` is supplied, returns an additive versioned ``admissionProof``
        cryptographically binding that one-use challenge, the exact inputs, authenticated holder,
        lossless timestamps, live ownership observation and admission verdict.

        Args:
            repo: owner/name of the repository being admitted.
            number: The issue number being admitted.
            scope: Exact scope being authorized (a proposal receipt cannot authorize
                implementation).
            receipt: The authenticated receipt returned by issue-reserve.
            expected_holder: Optional expected authenticated holder (for lane/owner verification).
            max_evidence_age_seconds: Optional freshness ceiling for upstream ownership evidence.
            challenge: Optional fresh unpredictable caller challenge (32-128 URL-safe characters)
                to request a versioned HMAC-SHA256 signed ``admissionProof``.
            revision: Optional exact selection revision bound to the reservation.
            membership: Optional canonical ascending issue membership list bound to the reservation.
        """
        raw_receipt = receipt.model_dump(by_alias=True, exclude_none=True)
        raw_expected = (
            expected_holder.model_dump(by_alias=True, exclude_none=True)
            if expected_holder is not None
            else None
        )
        return await run(
            lambda: reservations.issue_reservation_verify(
                get(),
                repo,
                number,
                scope,
                raw_receipt,
                raw_expected,
                max_evidence_age_seconds,
                challenge,
                revision,
                membership,
            )
        )

    async def issue_reservation_release(
        repo: Repo,
        number: StrictPositiveInt,
        generation: StrictPositiveInt | None = None,
    ) -> CommandResult[Any]:
        """Release an active reservation held by this caller while keeping its generation counter.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
            generation: Optional expected generation to guard against releasing a newer hold.
        """
        return await write(
            lambda: reservations.issue_reservation_release(get(), repo, number, generation, False)
        )

    async def issue_reservation_release_owner(
        repo: Repo,
        number: StrictPositiveInt,
        generation: StrictPositiveInt | None = None,
        force: bool = False,
    ) -> CommandResult[Any]:
        """Release an active reservation; with force, the owner clears any holder's reservation.

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
            generation: Optional expected generation to guard against releasing a newer hold.
            force: Clear the reservation whoever holds it (owner only).
        """
        return await write(
            lambda: reservations.issue_reservation_release(get(), repo, number, generation, force)
        )

    return {
        "issue-reserve": issue_reserve,
        "issue-reservation-get": issue_reservation_get,
        "issue-reservation-verify": issue_reservation_verify,
        "issue-reservation-release": (
            issue_reservation_release_owner if route == "owner" else issue_reservation_release
        ),
    }


def _pr_part_commands(get: Callable[[], Gateway]) -> dict[str, Any]:
    """``pr-review-parts`` (#4506)."""
    write = _writer(get)

    async def pr_review_parts(repo: Repo, number: Number, parts: list[str]) -> CommandResult[Any]:
        """Post, replace, or delete bot-authored ``afd-findings-part`` comments on an open
        gateway pull request (#4506).

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The open gateway-authored pull request number.
            parts: Ordered ``afd-findings-part`` comment bodies (part 1..N of N), or ``[]`` to
                delete existing bot review part comments. Each part is checked for secrets, size
                and strict v1 block format before any comment is written.
        """
        return await write(lambda: service_pr_parts.pr_review_parts(get(), repo, number, parts))

    return {"pr-review-parts": pr_review_parts}


def _recovery_commands(get: Callable[[], Gateway]) -> dict[str, Any]:
    """issue-claim-pending and issue-claim-recover (#5501)."""
    run, write = _run, _writer(get)

    async def issue_claim_pending(repo: Repo, number: StrictPositiveInt) -> CommandResult[Any]:
        """List an issue's ordinary claims GitHub left unanswered, with the exact identity
        issue-claim-recover takes, and those already settled (owner only).

        Args:
            repo: owner/name of a repository this gateway serves.
            number: The issue number.
        """
        return await run(lambda: claim_recovery.issue_claim_pending(get(), repo, number))

    async def issue_claim_recover(
        repo: Repo,
        numbers: Annotated[list[StrictPositiveInt], Field(min_length=1, max_length=20)],
        holder: Holder,
        caller: ClaimCaller,
        attempt: ClaimAttempt,
    ) -> CommandResult[Any]:
        """Free the issues of one ordinary claim GitHub never recorded, or recorded and whose lease
        ended, on proof (owner only).

        Call it twice, unchanged. The first call opens the recovery (state settling) and answers
        settlesAt. A call after that resolves it, once GitHub shows a later comment by the
        gateway and fresh, whole reads still lack this attempt's marker (state resolved), or all
        show it with its lease over (state lapsed). A claim recorded in part is refused. It never
        writes to GitHub, and a repeat after it settled changes nothing.

        Args:
            repo: owner/name of the repository the claim named.
            numbers: Every issue of the claim, in order, as issue-claim-pending answers them.
            holder: The branch and machine the claim was for.
            caller: The token that asked for the claim.
            attempt: The attempt's id.
        """
        # Without keys it runs alone, so no claim, release or reservation can be in flight.
        return await write(
            lambda: claim_recovery.issue_claim_recover(
                get(),
                repo,
                numbers,
                holder.model_dump(),
                caller.model_dump(by_alias=True),
                attempt,
            )
        )

    return {
        "issue-claim-pending": issue_claim_pending,
        "issue-claim-recover": issue_claim_recover,
    }


def make_commands(
    route: str, get: Callable[[], Gateway], host: str
) -> dict[str, Callable[..., Any]]:
    """The commands ``route`` serves; ``get`` returns that route's Gateway."""
    handlers = {
        **_reads_claims_and_issues(route, get, host),
        **_lane_and_records(get),
        **_pr_part_commands(get),
        **_writer_commands(get),
        **_reservation_commands(route, get),
        **_recovery_commands(get),
    }
    return {name: handlers[name] for name in ROUTES[route]}
