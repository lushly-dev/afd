"""Intake: what triage left untriaged or labelled against the rules, what a cell may take
next, and which claims have outlived their lease.

The rules are ``labels``' (shared with ``scripts/issue-labels.mjs``); claims are read from the
claim comments of ``status:in-progress`` issues (``claims``).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any

from botcore_factory.claims import Claim, current_claim
from botcore_factory.labels import (
    ACCEPTED,
    IN_PROGRESS,
    PLANNED,
    WINDOWS_FILE,
    Acceptance,
    Candidate,
    Trust,
    dispatch_order,
    held_reasons,
    is_accepted_deferral,
    is_untriaged,
    issue_violations,
    outside_reason,
)
from botcore_factory.runtime import Factory, Refusal, fix_input
from botcore_factory.world import GitHub, Issue, PullRequest, WorldError


@dataclass(frozen=True)
class Backlog:
    """One consistent read of the issues, their claims and the open PRs that would close them."""

    issues: tuple[Issue, ...]
    definitions: list[dict[str, Any]]
    with_open_pr: frozenset[int]
    claims: dict[int, Claim | None]
    now: datetime
    #: The trusted authors; None when the adapter names no list (no author rule). Required,
    #: so a caller cannot leave the rule out by forgetting it.
    trust: Trust | None
    #: The open PRs that would close each issue.
    open_prs: dict[int, tuple[PullRequest, ...]] = field(default_factory=dict)
    #: The branch the lane merges into.
    base_branch: str = "main"
    #: The major windows file (``labels.load_windows``), which holds ``breaking`` issues; None
    #: when it is missing or unreadable, which holds every one.
    windows: dict[str, Any] | None = None
    #: The file the hold messages name: the adapter's ``major_windows``.
    windows_source: str = WINDOWS_FILE
    #: Why each outside issue's dated read failed, which holds it (#4343): issue-check names
    #: it, so an outage does not read as an acceptance the owner must give again.
    undated: dict[int, str] = field(default_factory=dict)

    @property
    def claimed(self) -> frozenset[int]:
        return frozenset(self.claims)

    def candidate(self, issue: Issue) -> Candidate:
        return Candidate(
            issue.number,
            issue.labels,
            issue.assigned,
            issue.created_at,
            issue.author,
            issue.acceptance,
            issue.parent,
        )

    def violations(self, issue: Issue) -> list[str]:
        return issue_violations(
            issue.labels,
            issue.assigned,
            self.definitions,
            author=issue.author,
            trust=self.trust,
            acceptance=issue.acceptance,
        )

    def open_issues(self) -> list[Issue]:
        return [issue for issue in self.issues if issue.state == "OPEN"]

    def only_own_pr(self, number: int, branch: str | None) -> bool:
        """Whether exactly one open PR would close ``number``, and it is one the lane updates
        for ``branch``: that branch in this repository (never a fork's of the same name), into
        the lane's base, opened by a bot (the gateway's App: its ``pr-open`` refuses a person's
        PR). A fleet branch left stranded with its PR open, which its cell may take back
        (lushly-dev/afd#4003)."""
        found = self.open_prs.get(number, ())
        if not branch or len(found) != 1:
            return False
        pr = found[0]
        return (
            pr.branch == branch
            and not pr.cross_repository
            and pr.base == self.base_branch
            and pr.by_bot
        )


def read_backlog(
    factory: Factory, numbers: Sequence[int] | None = None, *, from_base: bool = False
) -> Backlog:
    """Read issues (all open ones, or the numbered ones), open PRs and the claims of claimed issues.

    Any failed read raises WorldError: the check never answers from a partial read. With
    ``from_base`` (cell-register) the trusted authors are the base's (``Factory.base_trust``),
    not this checkout's (#4164). The one exception is ``dated``'s second read of an accepted
    outside issue, whose failure holds that issue instead.
    """
    if numbers and any(not isinstance(n, int) or isinstance(n, bool) or n < 1 for n in numbers):
        raise Refusal(
            "VALIDATION_ERROR",
            f"Not issue numbers: {list(numbers)}",
            "Pass numbers as a list of issue numbers, or leave it out to check every open issue",
            recovery=fix_input("numbers"),
        )
    definitions = factory.definitions()
    trust = factory.base_trust() if from_base else factory.trust()
    if trust is not None and trust.transient:
        # A base that cannot be fetched now is a failed read, never a list that trusts no one:
        # that would refuse the owner's own issue as outside work.
        raise WorldError(trust.problem or "the base's trusted-author list could not be read")
    github = factory.world.github
    issues = [github.get_issue(n) for n in numbers] if numbers else github.list_issues()
    pairs = zip(numbers, issues, strict=True) if numbers else ()
    wrong = [(n, issue.number) for n, issue in pairs if issue.number != n]
    if wrong:  # A read of another issue would lend it this one's labels and acceptance.
        raise WorldError(f"The read of issue {wrong[0][0]} returned issue {wrong[0][1]}")
    undated: dict[int, str] = {}
    issues = [dated(github, issue, trust, undated) for issue in issues]
    pulls = github.open_pull_requests()
    with_open_pr = frozenset(n for pr in pulls for n in pr.closes)
    open_prs: dict[int, list[PullRequest]] = {}
    for pr in pulls:
        for n in dict.fromkeys(pr.closes):
            open_prs.setdefault(n, []).append(pr)
    now = factory.world.clock.now()
    gateway_claims = github.list_claims()
    if gateway_claims is not None:
        claims: dict[int, Claim | None] = {
            issue.number: gateway_claims.get(issue.number)
            for issue in issues
            if issue.state == "OPEN" and IN_PROGRESS in issue.labels
        }
    else:
        claims = {
            issue.number: current_claim(github.comments(issue.number), now)
            for issue in issues
            if issue.state == "OPEN" and IN_PROGRESS in issue.labels
        }
    return Backlog(
        tuple(issues),
        definitions,
        with_open_pr,
        claims,
        now,
        trust,
        {n: tuple(found) for n, found in open_prs.items()},
        factory.config.base_branch,
        factory.windows(),
        factory.config.major_windows or "major_windows (not set in [plugins.factory])",
        undated,
    )


def dated(
    github: GitHub, issue: Issue, trust: Trust | None, failures: dict[int, str] | None = None
) -> Issue:
    """``issue`` with its acceptance dated when it is outside work carrying ``intake:accepted``
    (#4343): the list read gives no dates, so it is read again by number through the gateway,
    whose read dates the label and counts only the owner's or the App's. A read that fails
    leaves the acceptance undated, which holds the issue, as cell-register would, and records
    why in ``failures``."""
    if (
        trust is None
        or trust.trusts(issue.author)
        or ACCEPTED not in issue.labels
        or issue.acceptance is not None
        or issue.state != "OPEN"
    ):
        return issue
    try:
        read = github.get_issue(issue.number)
    except WorldError as exc:
        why = f"the gateway's dated read failed: {exc}"
    else:
        if read.number == issue.number:
            # Only the labels and their dates come from the second read, as in
            # issue-labels.mjs: a label taken off since the list read is judged as it now is.
            undated = Acceptance(None, None) if ACCEPTED in read.labels else None
            return replace(issue, labels=read.labels, acceptance=read.acceptance or undated)
        why = f"the gateway's dated read returned issue {read.number}"
    if failures is not None:
        failures[issue.number] = why
    return replace(issue, acceptance=Acceptance(None, None))


def dispatchable(backlog: Backlog) -> list[int]:
    ready, _ = dispatch_order(
        [backlog.candidate(issue) for issue in backlog.open_issues()],
        backlog.definitions,
        backlog.with_open_pr,
        backlog.claimed,
        backlog.windows,
        backlog.windows_source,
        trust=backlog.trust,
    )
    return [issue.number for issue in ready]


def stale_claims(backlog: Backlog) -> list[dict[str, Any]]:
    """Claimed issues whose lease expired, or that carry no claim comment at all."""
    stale = []
    for number, claim in sorted(backlog.claims.items()):
        if claim is None:
            stale.append({"number": number, "branch": None, "machine": None, "leaseUntil": None})
        elif claim.expired(backlog.now):
            stale.append({"number": number, **claim.describe()})
    return stale


def check(backlog: Backlog) -> dict[str, Any]:
    """The full intake report, every list in a stable order."""
    issues = sorted(backlog.open_issues(), key=lambda issue: issue.number)
    _, held = dispatch_order(
        [backlog.candidate(issue) for issue in issues],
        backlog.definitions,
        backlog.with_open_pr,
        backlog.claimed,
        backlog.windows,
        backlog.windows_source,
        trust=backlog.trust,
    )
    report: dict[str, Any] = {
        "untriaged": [issue.number for issue in issues if is_untriaged(issue.labels)],
        # Deferred, then accepted by the owner: triage classifies them again.
        # Outside work counts only once its acceptance stands, as dispatch judges it (#4343).
        "accepted": [
            issue.number
            for issue in issues
            if is_accepted_deferral(issue.labels)
            and outside_reason(
                issue.labels,
                author=issue.author,
                acceptance=issue.acceptance,
                trust=backlog.trust,
            )
            is None
        ],
        "violations": [
            {"number": issue.number, "rule": rule}
            for issue in issues
            for rule in backlog.violations(issue)
        ],
        "dispatchable": dispatchable(backlog),
        # Related issues (same area and files) are not computed yet; the foreman names a
        # package itself with cell-register's related_because.
        "related": [],
        "staleClaims": stale_claims(backlog),
        "held": held,
    }
    if backlog.undated:
        # Held because the acceptance could not be dated, not because the owner must act.
        report["undatedReads"] = [
            {"number": number, "reason": reason}
            for number, reason in sorted(backlog.undated.items())
        ]
    if backlog.trust is not None and backlog.trust.problem:
        # Every author reads as outside; say why rather than leave the holds unexplained.
        report["trustedAuthors"] = {"problem": backlog.trust.problem}
    return report


def not_dispatchable_reasons(
    backlog: Backlog, issue: Issue, *, allow_own_claim: bool = False, branch: str | None = None
) -> list[str]:
    """Why a cell may not take ``issue``; empty when it may.

    When ``allow_own_claim`` is true (resuming this branch/machine's own partial claim, or
    taking back a stranded branch whose claim is missing or lapsed), the matching claim and
    its ``status:in-progress`` label are exempted while every other hold (assignee,
    ``needs:decision``, open closing PR, rule violations) is still evaluated. An open closing
    PR whose head is ``branch`` itself, and no other, does not hold it: the lane updates
    that PR (lushly-dev/afd#4003).
    """
    if issue.state != "OPEN":
        return [f"#{issue.number} is {issue.state.lower()}"]
    with_open_pr = backlog.with_open_pr
    if backlog.only_own_pr(issue.number, branch):
        with_open_pr = with_open_pr - {issue.number}
    if not allow_own_claim:
        if PLANNED not in issue.labels:
            statuses = [label for label in issue.labels if label.startswith("status:")]
            return [f"#{issue.number} is not planned ({', '.join(statuses) or 'no status label'})"]
        candidate = backlog.candidate(issue)
        return held_reasons(
            candidate,
            backlog.definitions,
            with_open_pr,
            backlog.claimed,
            backlog.windows,
            backlog.windows_source,
            trust=backlog.trust,
        )
    if PLANNED not in issue.labels and IN_PROGRESS not in issue.labels:
        statuses = [label for label in issue.labels if label.startswith("status:")]
        return [f"#{issue.number} is not planned ({', '.join(statuses) or 'no status label'})"]
    # Validate original status-label conflicts (e.g., both status:planned and status:in-progress)
    # before substituting our own status:in-progress with status:planned for remaining hold checks.
    orig_status_problems = [
        p for p in backlog.violations(issue) if "status label" in p or "left beside" in p
    ]
    labels = tuple(PLANNED if label == IN_PROGRESS else label for label in issue.labels)
    candidate = Candidate(
        issue.number,
        labels,
        issue.assigned,
        issue.created_at,
        issue.author,
        issue.acceptance,
        issue.parent,
    )
    claimed = backlog.claimed - {issue.number}
    reasons = held_reasons(
        candidate,
        backlog.definitions,
        with_open_pr,
        claimed,
        backlog.windows,
        backlog.windows_source,
        trust=backlog.trust,
    )
    if orig_status_problems:
        reasons.append(f"breaks a rule: {'; '.join(orig_status_problems)}")
    return reasons
