"""What the gateway's commands do, over a ``GitHub`` port, its config and its own state.

Each method returns a CommandResult. Reads normalise GitHub's states; writes are made as the
App's bot, are idempotent so a caller can retry the same call, check their text for secrets
first and spend the caller's write budget. Who is calling comes from the call's context
(``botcore.context.current_call``), which the route's verified token sets.
"""

from __future__ import annotations

import difflib
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any, TypeVar, cast

from afd import CommandResult, error, success
from botcore.context import current_call

from botcore_factory.gateway import claim_makers as makers
from botcore_factory.gateway import claims as claim_rules
from botcore_factory.gateway import service_merge, service_refs, service_reviews, service_workflow
from botcore_factory.gateway.cache import CachedGitHub
from botcore_factory.gateway.claims import (
    IN_PROGRESS,
    PLANNED,
    TRIAGE,
    Claim,
    Release,
    iso,
    parse_time,
    valid_prior_status,
)
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import (
    GitHub,
    GitHubRefused,
    GitHubUnavailable,
    HeadMoved,
    comment_url,
)
from botcore_factory.gateway.intake import read_trust, unaccepted
from botcore_factory.gateway.secrets import CLOSING_KEYWORD, check_text, ref_is_well_formed
from botcore_factory.gateway.state import GatewayState, journal_size
from botcore_factory.labels import ACCEPTED, Trust

DEDUPE = "factory-gateway:dedupe"
VERIFICATION = "factory/verification"
#: How long the gateway keeps its own verification records. GitHub's list of check runs lags
#: the write that created one (#2401); a merge follows its record within minutes.
VERIFICATION_DAYS = 7
#: How long a host's lane report counts after its last heartbeat: gateway-status shows a
#: stopped lane by its last report for that long, then as never reported; the next heartbeat
#: for the repository drops it from state.json.
LANE_REPORT_DAYS = 7
QUEUE_PREFIX = "refs/factory/queue/"
HEADS_PREFIX = "refs/heads/"
RETRY_MS = 2000
_T = TypeVar("_T")
MERGEABLE = {"MERGEABLE": "clean", "CONFLICTING": "conflict", "BLOCKED": "blocked"}


def _pushed_branch(ref: str) -> str | None:
    """The branch a pushed ref is (``refs/heads/<branch>`` or the lane's
    ``refs/factory/queue/<branch>``), the name a review record keeps; None for any other ref."""
    for prefix in (HEADS_PREFIX, QUEUE_PREFIX):
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    return None


class Refusal(Exception):
    """A refusal raised from deep in a command; ``guard`` turns it into its CommandResult."""

    def __init__(self, result: CommandResult[Any]) -> None:
        super().__init__(result.error.message if result.error else "refused")
        self.result = result


def refuse(code: str, message: str, suggestion: str, **details: Any) -> Refusal:
    return Refusal(error(code, message, suggestion=suggestion, details=details or None))


def guard(body: Callable[[], CommandResult[Any]]) -> CommandResult[Any]:
    try:
        return body()
    except Refusal as refusal:
        return refusal.result
    except GitHubUnavailable as exc:
        return unavailable(exc)
    except GitHubRefused as exc:
        return refused_by_github(exc)


def refused_by_github(exc: GitHubRefused) -> CommandResult[Any]:
    return error(
        "GITHUB_REFUSED",
        f"GitHub refused the call: {exc}",
        suggestion="Read GitHub's message: fix what it names (permission, rule or state), "
        "then call again; repeating the same call will not help",
    )


def unavailable(exc: Exception) -> CommandResult[Any]:
    return error(
        "GITHUB_UNAVAILABLE",
        f"GitHub did not answer: {exc}",
        suggestion="Retry the same call; it is safe to repeat",
        retryable=True,
    )


def unkeyed(write: Callable[[], _T], what: str, look: str, **details: Any) -> _T:
    """Make a write that has no dedupe_key to find it again (#2850). If GitHub did not answer
    after the request reached it, it may still have made the write, so repeating the call could
    make it twice: that outage is not retryable, and the suggestion says where to look
    first. One GitHub cannot have acted on (``sent`` False) stays the plain retryable outage."""
    try:
        return write()
    except GitHubUnavailable as exc:
        if not exc.sent:
            raise
        raise Refusal(
            error(
                "GITHUB_UNAVAILABLE",
                f"GitHub did not answer {what}, which it may still have made: {exc}",
                suggestion=f"Do not repeat the call blindly: {look}. Pass a dedupe_key next "
                "time, and a repeat finds the first instead of writing twice",
                retryable=False,
                details=details or None,
            )
        ) from None


def _actor() -> dict[str, Any]:
    actor = getattr(current_call(), "actor", None)
    if actor is None:
        return {}
    found = {"kind": actor.kind, "id": actor.id, "onBehalfOf": actor.on_behalf_of}
    return {key: value for key, value in found.items() if value is not None}


class Gateway:
    """One route's view of the gateway: the same GitHub, config and state, the route's rules."""

    def __init__(  # noqa: PLR0913 - the shared state and the mirror reads it is given
        self,
        github: GitHub,
        config: GatewayConfig,
        state: GatewayState,
        route: str,
        clock: Callable[[], datetime] | None = None,
        contains: Callable[[str, str, str], bool] | None = None,
        inspect: Callable[[str, str, int, int], dict[str, Any] | None] | None = None,
        merged_from: Callable[[str, str, Callable[[str], bool]], list[str]] | None = None,
        rebased_from: Callable[[str, str, list[str]], str | None] | None = None,
    ) -> None:
        #: One cache per process: the server wraps its port once and every route shares it.
        self.scans = (
            github
            if isinstance(github, CachedGitHub)
            else CachedGitHub(github, config.cache.graphql_seconds)
        )
        #: The same object, typed as the port it forwards every other call to.
        self.github = cast(GitHub, self.scans)
        self.config = config
        self.state = state
        self.route = route
        self._clock = clock
        #: ``contains(repo, head, commit)``: whether ``head`` contains ``commit``, read from the
        #: repository's mirror. Without it (the fake GitHub's fixtures) an upload's
        #: ``ancestors`` list stands in; an upload the server reads never carries one.
        self._contains = contains
        #: ``inspect(repo, head, max_read_bytes, max_total_bytes)``: a commit's parents and
        #: top-level tree, read from the repository's mirror (``uploads.mirror_commit``); None
        #: without a mirror.
        self.inspect = inspect
        #: ``merged_from(repo, head)``: the commits ``head`` was made from by clean merges of
        #: main, nearest first (``uploads.mirror_merged_from``); a review of one of them carries
        #: to ``head``. Without it no review carries.
        self._merged_from = merged_from
        #: ``rebased_from(repo, head, candidates)``: the first of a branch's reviewed heads,
        #: newest first, that ``head`` is a clean rebase of onto main
        #: (``uploads.mirror_rebased_from``, #4595); its review carries to ``head``. Without it
        #: no review carries across a rebase.
        self._rebased_from = rebased_from

    # ── shared rules ──────────────────────────────────────────────────────

    def now(self) -> datetime:
        if self._clock is not None:
            return self._clock()
        fixed = parse_time(self.github.now())
        return fixed or datetime.now(UTC)

    def repo(self, repo: str) -> None:
        if repo not in self.config.repositories:
            served = ", ".join(self.config.repositories)
            raise refuse(
                "REPO_NOT_ALLOWED",
                f"{repo} is not served by this gateway; it serves {served}",
                "Call gateway-status for the repositories this gateway serves",
                repositories=self.config.repositories,
            )

    def text(self, **fields: str | None) -> None:
        refusal = check_text(fields, self.config.secret_patterns, self.config.body_max_bytes)
        if refusal is not None:
            raise Refusal(refusal)

    def spend(self, command: str, count: int = 1) -> None:
        """Count ``count`` writes against the caller's hourly budget, or refuse them all."""
        budget = self.config.writes_per_hour.get(self.route)
        actor = _actor().get("id") or self.route
        now = self.now()
        log = [
            entry
            for entry in self.state.get("writes", [])
            if (at := parse_time(entry["at"])) is not None and at > now - timedelta(hours=1)
        ]
        mine = [entry for entry in log if entry["actor"] == actor]
        if budget is not None and len(mine) + count > budget:
            raise refuse(
                "WRITE_BUDGET_EXCEEDED",
                f"{actor} made {len(mine)} writes in the last hour; the {self.route} budget "
                f"is {budget}",
                "Stop and check for a loop; the budget frees as the hour passes, and the "
                "owner can raise writesPerHour",
                budget=budget,
                route=self.route,
            )
        log += [{"at": iso(now), "actor": actor, "command": command}] * count
        self.state.put("writes", log)

    def offset(self, cursor: str | None) -> int:
        if cursor is None:
            return 0
        if not cursor.isdigit():
            raise refuse(
                "VALIDATION_ERROR",
                f"cursor {cursor!r} is not one this gateway returned",
                "Pass the nextCursor of the previous page, or leave cursor out for the first",
            )
        return int(cursor)

    def issue_or_refuse(self, repo: str, number: int) -> dict[str, Any]:
        issue = self.github.issue(repo, number)
        if issue is None:
            raise refuse(
                "NOT_FOUND",
                f"{repo} has no issue {number}",
                "Check the number; for a pull request call pr-status",
            )
        if type(issue.get("number")) is not int or issue["number"] != number:  # #4343
            raise Refusal(unavailable(ValueError(f"the read of {repo}#{number} names another")))
        return issue

    def pull_or_refuse(self, repo: str, number: int) -> dict[str, Any]:
        pull = self.github.pull(repo, number)
        if pull is None:
            raise refuse(
                "NOT_FOUND",
                f"{repo} has no pull request {number}",
                "Check the number; for an issue call issue-get",
            )
        return pull

    def claim(self, repo: str, number: int) -> Claim | Release | None:
        issue = self.github.issue(repo, number)
        comments = issue.get("comments", []) if issue else self.github.comments(repo, number)
        return claim_rules.read_claim(
            number,
            comments,
            self.config,
            self.now(),
            closed_at=claim_rules.reopened_close_at(issue),
        )

    def labels_known(self, repo: str, labels: list[str]) -> None:
        known = self.github.repo_labels(repo)
        for label in labels:
            if label not in known:
                meant = difflib.get_close_matches(label, known, n=1, cutoff=0.5)
                raise refuse(
                    "LABEL_UNKNOWN",
                    f"{label} is not a label {repo} defines",
                    (f"Use {meant[0]}, or a" if meant else "Use a")
                    + " label from the repository's label set; the gateway never creates one",
                    label=label,
                )

    def owner_accepts(self, labels: list[str]) -> None:
        """Refuse ``intake:accepted`` on every route but the owner's: it is the owner's
        acceptance of an issue from an account outside the trusted-author list (#4149), so no
        agent may add it. Removing it only holds the issue back, so it is never refused."""
        if ACCEPTED in labels and self.route != "owner":
            raise refuse(
                "FORBIDDEN",
                f"Only the owner adds {ACCEPTED}; the {self.route} route may not",
                f"Leave {ACCEPTED} to the owner: defer the issue with needs:decision, assigned "
                "to the owner, and the owner reads it and adds the label if they accept it",
                label=ACCEPTED,
                route=self.route,
            )

    def outside_or_refuse(
        self, issue: dict[str, Any], trust: Trust | None, done: str = "claimed"
    ) -> None:
        """Refuse outside work the owner has not accepted (#4343), before any write."""
        reason = unaccepted(issue, trust)
        if reason is not None:
            raise refuse(
                "NOT_DISPATCHABLE",
                f"Issue {issue['number']} is {reason}; nothing was {done}",
                f"Leave it to the owner: only the owner adds {ACCEPTED}, after reading the issue "
                "as it now stands. Defer it with needs:decision, assigned to the owner, and "
                "take another issue",
                number=issue["number"],
                **(
                    {"trustedAuthors": {"problem": trust.problem}}
                    if trust and trust.problem
                    else {}
                ),
            )

    def claim_lost(self, repo: str, closes: list[int], branch: str | None) -> None:
        if branch is None:
            return
        for number in closes:
            record = self.claim(repo, number)
            if isinstance(record, Claim) and record.branch != branch:
                raise refuse(
                    "CLAIM_LOST",
                    f"Issue {number} is now held by {record.describe()}, not {branch}",
                    "Stop work on this branch: the foreman drops it with lane-drop, or the new "
                    "holder finishes the issue",
                    number=number,
                    holder=record.holder(),
                )

    # ── reads ─────────────────────────────────────────────────────────────

    def status(self, host: str, writes: list[str]) -> CommandResult[Any]:
        size, oldest = journal_size(self.state.journal_dir)
        limit = self.github.rate_limit()
        # Read credential ages after rate_limit() so the App adapter has already
        # fetched or refreshed its installation token before reporting ages.token.
        ages = self.github.ages()
        default_reset = iso(self.now() + timedelta(hours=1))
        rate_limit: dict[str, Any] = {
            "remaining": limit.get("remaining"),
            "resetAt": limit.get("resetAt") or default_reset,
        }
        graphql = limit.get("graphql")
        if isinstance(graphql, dict):
            rate_limit["graphql"] = {
                "remaining": graphql.get("remaining"),
                "resetAt": graphql.get("resetAt") or default_reset,
            }
        reported_ages: dict[str, int | None] = {
            "appKey": ages.get("appKey"),
            "token": ages.get("token"),
        }
        if ages.get("readOnlyToken") is not None:
            reported_ages["readOnlyToken"] = ages["readOnlyToken"]
        return success(
            {
                "host": host,
                "writes": writes,
                "identity": self.config.bot,
                "app": self.config.app,
                "repos": self.config.repositories,
                "rateLimit": rate_limit,
                "ages": reported_ages,
                "journal": {"bytes": size, "oldest": oldest},
                "lanes": [self._lane(repo) for repo in self.config.repositories],
            },
            reasoning=f"{host} on {self.config.app}, writing as {self.config.bot}",
        )

    def lane_heartbeat(
        self, repo: str, host: str, running: bool, queued: int, last_merge_at: str | None
    ) -> CommandResult[Any]:
        """Keep what a repository's lane on ``host`` says of itself, as of now; gateway-status
        reports it. Each host's report is kept apart, so one host cannot hide another's."""
        self.repo(repo)
        self.text(host=host)
        actor = _actor().get("id") or ""
        if self.route == "heartbeat" and actor.rpartition("@")[1:] != ("@", host):
            raise refuse(
                "HOST_NOT_TOKEN_S",
                f"This heartbeat token reports for {actor or 'no host'}, not {host}",
                "Send the host the token was issued for, or issue a token whose actor is "
                f"lane-heartbeat@{host}",
                actor=actor,
                host=host,
            )
        merged = None if last_merge_at is None else _time_or_none(last_merge_at)
        if last_merge_at is not None and merged is None:
            raise refuse(
                "VALIDATION_ERROR",
                f"last_merge_at {last_merge_at!r} is not an ISO 8601 time with its zone",
                "Send the time of the lane's last merge as ISO 8601 with its zone, or leave it out",
            )
        now = self.now().astimezone(UTC)
        report: dict[str, Any] = {
            "host": host,
            "running": running,
            "queued": queued,
            "lastMergeAt": None if merged is None else iso(merged.astimezone(UTC)),
            "reportedAt": iso(now),
            "by": _actor().get("id") or self.route,
        }
        lanes = dict(self.state.get("lanes", {}))
        kept = {
            name: row
            for name, row in (lanes.get(repo) or {}).items()
            if (at := _time_or_none(str(row.get("reportedAt")))) is not None
            and now - at < timedelta(days=LANE_REPORT_DAYS)
        }
        kept[host] = report
        lanes[repo] = kept
        self.state.put("lanes", lanes)
        return success(
            {"lane": self._lane(repo)},
            reasoning=f"The {repo} lane on {host} is {'running' if running else 'not running'}, "
            f"{queued} queued",
        )

    def _lane(self, repo: str) -> dict[str, Any]:
        """A repository's lane as gateway-status shows it. Of the hosts that reported, the
        newest report that says running and is younger than ``laneStaleMinutes``, else the
        newest report of all; running only in the first case. ``otherHosts`` lists any other
        host whose recent report also says running: two lanes would both merge."""
        now = self.now()
        reports = [
            row
            for row in (self.state.get("lanes", {}).get(repo) or {}).values()
            if (at := _time_or_none(str(row.get("reportedAt")))) is not None
            and now - at < timedelta(days=LANE_REPORT_DAYS)
        ]
        if not reports:
            return {"repo": repo, "running": False, "stale": True, "reportedAt": None}
        reports.sort(key=lambda row: str(row.get("reportedAt")), reverse=True)
        live = [row for row in reports if row.get("running") and self._fresh(row, now)]
        shown = live[0] if live else reports[0]
        lane = {
            "repo": repo,
            "host": shown.get("host"),
            "running": bool(live),
            "stale": not self._fresh(shown, now),
            "queued": shown.get("queued"),
            "lastMergeAt": shown.get("lastMergeAt"),
            "reportedAt": shown.get("reportedAt"),
        }
        others = [
            {"host": row.get("host"), "reportedAt": row.get("reportedAt")} for row in live[1:]
        ]
        if others:
            lane["otherHosts"] = others
        return lane

    def _fresh(self, report: dict[str, Any], now: datetime) -> bool:
        """Whether ``report`` is younger than ``laneStaleMinutes``. One from the future (the
        clock moved back) is not: it cannot vouch for now."""
        reported = report.get("reportedAt")
        at = _time_or_none(reported) if isinstance(reported, str) else None
        limit = timedelta(minutes=self.config.lane_stale_minutes)
        return at is not None and at <= now and now - at < limit

    def issue_get(self, repo: str, number: int) -> CommandResult[Any]:
        self.repo(repo)
        issue = self.issue_or_refuse(repo, number)
        # The issue read carries every comment (the port pages past the last 100), as
        # claim-list reads them, so the claim needs no second read.
        record = claim_rules.read_claim(
            number,
            issue.get("comments", []),
            self.config,
            self.now(),
            closed_at=claim_rules.reopened_close_at(issue),
        )
        pulls = sorted(issue.get("closedBy", []))
        data = {
            "number": number,
            "state": issue["state"],
            "title": issue["title"],
            "labels": issue.get("labels", []),
            "assignees": issue.get("assignees", []),
            "author": issue.get("author"),
            "body": {"trust": "content", "text": issue.get("body", "")},
            **(
                {"accepted": {"at": issue.get("acceptedAt"), "editedAt": issue.get("editedAt")}}
                if ACCEPTED in issue.get("labels", [])
                else {}
            ),
            "linkedPrs": pulls,
            "subIssues": {"total": int(issue.get("subIssues") or 0)},
        }
        for key in ("type", "parent", "createdAt"):
            if issue.get(key) is not None:
                data[key] = issue[key]
        if isinstance(record, Claim):
            data["claim"] = self._claim_row(record, issue)
        return success(data, reasoning=f"Issue {number} is {issue['state']}")

    def comment_list(
        self, repo: str, number: int, limit: int, cursor: str | None
    ) -> CommandResult[Any]:
        self.repo(repo)
        issue = self.issue_or_refuse(repo, number)
        start = self.offset(cursor)
        comments = issue.get("comments", [])
        page = comments[start : start + limit]
        rows = [
            {
                "id": comment["id"],
                "author": comment.get("author"),
                "association": self._association(comment.get("author"), issue),
                "trust": "content",
                "text": comment.get("body", ""),
                "at": comment.get("at"),
            }
            for comment in page
        ]
        data: dict[str, Any] = {"comments": rows}
        if start + limit < len(comments):
            data["nextCursor"] = str(start + limit)
        return success(data, reasoning=f"{len(rows)} of {len(comments)} comments on {number}")

    def _association(self, login: str | None, issue: dict[str, Any]) -> str:
        if login == self.config.owner:
            return "OWNER"
        author = issue.get("author") or {}
        return author.get("association", "NONE") if author.get("login") == login else "NONE"

    def _claim_row(self, record: Claim, issue: dict[str, Any]) -> dict[str, Any]:
        return {
            "number": record.number,
            "holder": record.holder(),
            "leaseUntil": iso(record.lease_until),
            "stale": record.stale(self.now()),
            "legacy": record.legacy,
            "labelMatches": IN_PROGRESS in issue.get("labels", []),
        }

    def claim_list(self, repo: str, stale: bool | None) -> CommandResult[Any]:
        self.repo(repo)
        rows = []
        for issue in sorted(self.scans.cached_issues(repo), key=lambda i: i["number"]):
            if issue["state"] != "open":
                continue
            record = claim_rules.read_claim(
                issue["number"],
                issue.get("comments", []),
                self.config,
                self.now(),
                closed_at=claim_rules.reopened_close_at(issue),
            )
            if isinstance(record, Claim):
                row = self._claim_row(record, issue)
                if stale is None or row["stale"] == stale:
                    rows.append(row)
        lapsed = sum(row["stale"] for row in rows)
        return success({"claims": rows}, reasoning=f"{len(rows)} claims, {lapsed} lapsed")

    def required_check(
        self,
        repo: str,
        pull: dict[str, Any],
        runs: list[dict[str, Any]] | None = None,
        *,
        strict: bool = False,
    ) -> dict[str, Any]:
        """The required check on ``pull``'s head, from ``runs`` when the caller has read them.

        When ``strict`` is true (used by ``pr-merge``'s ``enqueue_only``), applies the lane's exact
        rules: only ``conclusion == "success"`` passes (``neutral`` and ``skipped`` do not), and
        legacy commit statuses stand in when no check run matches ``name``.
        """
        name = self.config.required_check.name
        if runs is None:
            runs = self.github.check_runs(repo, pull["head"])
        runs = [run for run in runs if run["name"] == name]
        if not runs:
            if strict:
                statuses = self.github.commit_statuses(repo, pull["head"])
                for status in statuses:
                    if status.get("context") == name:
                        raw = status.get("state")
                        if raw == "success":
                            return {"name": name, "state": "passed"}
                        if raw == "pending":
                            return {"name": name, "state": "running"}
                        return {"name": name, "state": "failed"}
            return {"name": name, "state": "missing"}
        run = runs[-1]
        if run.get("status") == "completed":
            passing = {"success"} if strict else {"success", "neutral", "skipped"}
            passed = run.get("conclusion") in passing
            return {"name": name, "state": "passed" if passed else "failed"}
        queued = parse_time(run.get("queuedAt"))
        if run.get("status") == "queued" and queued and not run.get("runner"):
            waited = (self.now() - queued).total_seconds() / 60
            if waited >= self.config.stall_minutes:
                row = {"name": name, "state": "stalled", "stalledMinutes": int(waited)}
                incident = self.github.actions_status() or {}
                if incident.get("incident"):
                    row["cause"] = f"GitHub status: {incident['incident']}"
                return row
        return {"name": name, "state": "running"}

    def pull_state(self, pull: dict[str, Any]) -> str:
        if pull["state"] == "merged" or pull.get("merged") or pull.get("mergedAt"):
            return "merged"
        return "open" if pull["state"] == "open" else "closed"

    def pr_status(self, repo: str, number: int) -> CommandResult[Any]:
        self.repo(repo)
        pull = self.pull_or_refuse(repo, number)
        runs = self.github.check_runs(repo, pull["head"])
        pull["checks"] = runs or pull.get("checks", [])
        state = self.pull_state(pull)
        data: dict[str, Any] = {
            "number": number,
            "state": state,
            "head": pull["head"],
            "closes": pull.get("closes", []),
            "autoMerge": bool(pull.get("autoMerge")),
            "settled": True,
        }
        if state == "merged":
            data["mergedAt"] = pull.get("mergedAt")
        if state == "open":
            if pull.get("mergeQueue"):
                # Open, not queued and no auto-merge after a queued pr-merge: it left the queue.
                data["mergeQueue"] = self._queued(pull, changed=False)["mergeQueue"]
            data["mergeable"] = MERGEABLE.get(str(pull.get("mergeable") or ""), "pending")
            data["requiredCheck"] = self.required_check(repo, pull, runs)
            data["checks"] = [
                {key: run.get(key) for key in ("name", "status", "conclusion") if run.get(key)}
                for run in pull["checks"]
            ]
            if data["mergeable"] == "pending":
                data["settled"], data["retryAfterMs"] = False, RETRY_MS
        return success(data, reasoning=f"Pull request {number} is {state}")

    # ── claims ────────────────────────────────────────────────────────────

    def issue_claim(
        self, repo: str, numbers: list[int], holder: dict[str, Any], lease_hours: float | None
    ) -> CommandResult[Any]:
        """All or none: every issue is checked, and the whole write budget spent, before the
        first write. A GitHub outage part-way leaves some claimed; retrying the same call
        renews those and claims the rest."""
        self.repo(repo)
        self.text(**{f"holder.{key}": value for key, value in holder.items()})
        now = self.now()
        trust = read_trust(self.github, self.config, repo)
        plan = []
        for number in dict.fromkeys(numbers):
            issue = self.issue_or_refuse(repo, number)
            if issue["state"] != "open":
                raise refuse(
                    "ISSUE_CLOSED",
                    f"Issue {number} is closed; nothing was claimed",
                    "Call issue-get to check each issue's state, and claim the open ones",
                    number=number,
                )
            self.outside_or_refuse(issue, trust)
            standing, _, _ = claim_rules.read_claims(
                number,
                self.github.comments(repo, number),
                self.config,
                now,
                closed_at=claim_rules.reopened_close_at(issue),
            )
            live_claims = [c for c in standing if not c.stale(now)]
            own_live = next(
                (c for c in live_claims if c.held_by(holder["branch"], holder["machine"])), None
            )
            if own_live is not None:
                makers.check(self, repo, own_live, "nothing was claimed")
                record: Claim | Release | None = own_live
                live = True
            elif live_claims:
                other = live_claims[-1]
                raise refuse(
                    "ALREADY_CLAIMED",
                    f"Issue {number} is held by {other.describe()}; nothing was claimed",
                    "Call claim-list for what is held, and claim a free issue",
                    number=number,
                    holder=other.holder(),
                    leaseUntil=iso(other.lease_until),
                )
            else:
                record = standing[-1] if standing else None
                live = False
            current_status = next(
                (lbl for lbl in issue.get("labels", []) if valid_prior_status(lbl) is not None),
                None,
            )
            prior_status = (
                (own_live.prior_status if own_live is not None else None)
                or current_status
                or (record.prior_status if isinstance(record, Claim) else None)
            )
            if (
                prior_status is None
                and own_live is None
                and not isinstance(record, Claim)
                and not any(lbl.startswith("execution:") for lbl in issue.get("labels", []))
                and TRIAGE in set(self.github.repo_labels(repo))
            ):
                prior_status = TRIAGE
            plan.append((issue, record, live, prior_status))
        until = now + timedelta(hours=lease_hours or self.config.lease_hours)
        self.spend("issue-claim", len(plan))
        rows = []
        for issue, record, live, prior_status in plan:
            number = issue["number"]
            makers.record(self, repo, number, holder, until, renewal=bool(live))
            self.github.add_comment(
                repo, number, claim_rules.claim_body(holder, until, status=prior_status)
            )
            self._swap_status(repo, number, list(issue.get("labels", [])), IN_PROGRESS)
            row = {
                "number": number,
                "holder": holder,
                "leaseUntil": iso(until),
                "renewed": bool(live),
            }
            if isinstance(record, Claim) and not live:
                row["previousHolder"] = record.holder()
            rows.append(row)
        return success(
            {"claims": rows, "record": {"label": IN_PROGRESS, "commentAuthor": self.config.bot}},
            reasoning=f"Claimed {', '.join(str(row['number']) for row in rows)} until {iso(until)}",
        )

    def issue_release(
        self, repo: str, number: int, holder: dict[str, Any], reason: str, force: bool
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.text(reason=reason, **{f"holder.{key}": value for key, value in holder.items()})
        issue = self.issue_or_refuse(repo, number)
        raw_comments = self.github.comments(repo, number)
        now = self.now()
        standing, releases_by_holder, last_release = claim_rules.read_claims(
            number,
            raw_comments,
            self.config,
            now,
            closed_at=claim_rules.reopened_close_at(issue),
        )
        live_standing = [c for c in standing if not c.stale(now)]
        same = (holder["branch"], holder["machine"])
        labels = list(issue.get("labels", []))
        has_in_progress = IN_PROGRESS in labels
        retained_status = next((lbl for lbl in labels if lbl.startswith("status:")), None)

        requested = next((c for c in standing if c.branch == holder["branch"]), None)
        target_claim: Claim | None = None
        if requested is not None:
            if not requested.held_by(*same) and not force:
                if same in releases_by_holder:
                    if issue["state"] != "open" and has_in_progress:
                        self.spend("issue-release")
                        final_label = self._release_labels(
                            repo, issue, restored_status=releases_by_holder[same].prior_status
                        )
                        return success(
                            {"released": True, "changed": True, "record": {"label": final_label}},
                            reasoning=f"Cleared {IN_PROGRESS} on closed issue {number}",
                        )
                    return success(
                        {"released": True, "changed": False, "record": {"label": retained_status}},
                        reasoning=(
                            f"Issue {number} was already released by {holder['branch']} on "
                            f"{holder['machine']}"
                        ),
                    )
                raise refuse(
                    "NOT_HOLDER",
                    f"Issue {number} is held by {requested.describe()}, not by "
                    f"{holder['branch']} on {holder['machine']}",
                    "Call claim-list to see the holder; only the holder, or the owner with force, "
                    "releases a claim",
                    holder=requested.holder(),
                )
            if not force:
                makers.check(self, repo, requested, "nothing was released")
            target_claim = requested
        elif force and standing:
            target_claim = live_standing[-1] if live_standing else standing[-1]
        elif same in releases_by_holder:
            rel = releases_by_holder[same]
            superseded = any((c.at, c.order) > (rel.at, rel.order) for c in standing)
            if issue["state"] == "open" and (live_standing or superseded):
                return success(
                    {"released": True, "changed": False, "record": {"label": retained_status}},
                    reasoning=(
                        f"Issue {number} was already released by {holder['branch']}; "
                        "a later or surviving claim now holds the issue"
                    ),
                )
            if has_in_progress:
                self.spend("issue-release")
                final_label = self._release_labels(repo, issue, restored_status=rel.prior_status)
                return success(
                    {"released": True, "changed": True, "record": {"label": final_label}},
                    reasoning=f"Cleared {IN_PROGRESS} on already-released issue {number}",
                )
            return success(
                {"released": True, "changed": False, "record": {"label": retained_status}},
                reasoning=f"Issue {number} was already released by {holder['branch']}",
            )
        elif standing:
            other = live_standing[-1] if live_standing else standing[-1]
            raise refuse(
                "NOT_HOLDER",
                f"Issue {number} is held by {other.describe()}, not by {holder['branch']} on "
                f"{holder['machine']}",
                "Call claim-list to see the holder; only the holder, or the owner with force, "
                "releases a claim",
                holder=other.holder(),
            )
        else:
            if isinstance(last_release, Release) and force and has_in_progress:
                self.spend("issue-release")
                final_label = self._release_labels(
                    repo, issue, restored_status=last_release.prior_status
                )
                return success(
                    {"released": True, "changed": True, "record": {"label": final_label}},
                    reasoning=f"Cleared {IN_PROGRESS} on already-released issue {number}",
                )
            raise refuse(
                "NOT_CLAIMED",
                f"Issue {number} is not claimed",
                "Call claim-list to see what is held; there is nothing to release",
                number=number,
            )

        self.spend("issue-release")
        released = target_claim.holder() if force else holder
        self.github.add_comment(
            repo,
            number,
            claim_rules.release_body(released, reason, status=target_claim.prior_status),
        )
        makers.forget(self, repo, number, target_claim.holder())
        surviving = (
            []
            if issue["state"] != "open"
            else [c for c in live_standing if c.branch != target_claim.branch]
        )
        kept = (
            retained_status
            if surviving
            else self._release_labels(repo, issue, restored_status=target_claim.prior_status)
        )
        return success(
            {"released": True, "changed": True, "record": {"label": kept}},
            reasoning=f"Released issue {number}" + (" by force" if force else ""),
        )

    def _release_labels(
        self, repo: str, issue: dict[str, Any], *, restored_status: str | None = None
    ) -> str | None:
        """Restore the status replaced by the claim (else ``status:planned`` when profiled, or
        ``status:triage`` when defined) on an open issue; on a closed one, only drop
        ``status:in-progress`` so a closed issue never reads as in progress or planned.
        Returns the status label remaining on the issue afterward (or ``None``)."""
        previous = list(issue.get("labels", []))
        if issue["state"] == "open":
            known = set(self.github.repo_labels(repo))
            prior = valid_prior_status(restored_status)
            target_status = (
                prior if prior is not None and (not known or prior in known) else PLANNED
            )
            self._swap_status(repo, issue["number"], previous, target_status)
            return target_status
        if IN_PROGRESS in previous:
            self.github.remove_label(repo, issue["number"], IN_PROGRESS)
        return next(
            (lbl for lbl in previous if lbl.startswith("status:") and lbl != IN_PROGRESS), None
        )

    def _swap_status(self, repo: str, number: int, previous: list[str], status: str) -> None:
        """Make ``status`` the issue's one status label, writing only the status labels that
        change: a label changed on GitHub since ``previous`` was read stays as GitHub has it."""
        if status not in previous:
            self.github.add_labels(repo, number, [status])
        stale = [label for label in previous if label.startswith("status:") and label != status]
        # status:in-progress goes last: while it stays, a retry after an outage takes the
        # release path again and finishes the swap.
        for label in sorted(stale, key=lambda label: label == IN_PROGRESS):
            self.github.remove_label(repo, number, label)

    # ── issues and comments ──────────────────────────────────────────────

    def issue_label(
        self, repo: str, number: int, add: list[str], remove: list[str]
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.owner_accepts(add)
        found = self.github.issue(repo, number)
        issue = found or self.pull_or_refuse(repo, number)
        self.labels_known(repo, [*add, *remove])
        previous = list(issue.get("labels", []))
        labels = [label for label in previous if label not in remove]
        labels += [label for label in add if label not in labels]
        changed = labels != previous
        # Planning or starting an issue meets the author rule claims do (#4343), judged on the
        # labels it would have. The owner newly adding the label in the same call accepts it; one
        # already there is judged as it stands, since adding it again writes no new event.
        accepting = ACCEPTED in add and ACCEPTED not in previous
        if found and not accepting and {PLANNED, IN_PROGRESS} & set(add) - set(previous):
            trust = read_trust(self.github, self.config, repo)
            self.outside_or_refuse({**issue, "labels": labels}, trust, "labelled")
        if changed:
            self.spend("issue-label")
            # One label at a time: a label changed on GitHub since the read stays as it is.
            added = [label for label in add if label not in previous]
            if added:
                self.github.add_labels(repo, number, added)
            for label in remove:
                if label in previous and label not in add:
                    self.github.remove_label(repo, number, label)
            # Labels another writer changed since the read stay as GitHub has them: report those.
            fresh = self.github.issue(repo, number) or self.github.pull(repo, number)
            labels = list(fresh.get("labels", [])) if fresh is not None else labels
        return success(
            {"labels": labels, "previous": previous, "changed": changed},
            reasoning=f"Issue {number} labels: {', '.join(labels) or 'none'}",
        )

    def issue_comment(
        self, repo: str, number: int, body: str, dedupe_key: str | None
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.text(body=body, dedupe_key=dedupe_key)
        is_issue = self.github.issue(repo, number) is not None
        if not is_issue and self.github.pull(repo, number) is None:
            self.issue_or_refuse(repo, number)
        url_kind = "issues" if is_issue else "pull"
        if dedupe_key:
            tag = f"<!-- {DEDUPE} {dedupe_key} -->"
            for comment in self.github.comments(repo, number):
                if comment.get("author") == self.config.bot and tag in comment.get("body", ""):
                    return success(
                        {
                            "url": comment_url(repo, number, comment["id"], kind=url_kind),
                            "deduplicated": True,
                        },
                        reasoning=f"Already posted under {dedupe_key}",
                    )
            body = f"{body}\n\n{tag}"
        self.spend("issue-comment")
        if dedupe_key:
            comment = self.github.add_comment(repo, number, body)
        else:
            comment = unkeyed(
                lambda: self.github.add_comment(repo, number, body),
                f"the comment on {number}",
                f"read issue {number}'s comments with comment-list; post only if it is missing",
            )
        return success(
            {
                "url": comment_url(repo, number, comment["id"], kind=url_kind),
                "deduplicated": False,
            },
            reasoning=f"Commented on {number}",
        )

    # ── pushes and pull requests ─────────────────────────────────────────

    def branch_push(
        self,
        repo: str,
        ref: str,
        head: str,
        bundle: str,
        expected_head: str | None = None,
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.text(ref=ref)
        if not ref_is_well_formed(ref):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"{ref} is not a well-formed full ref",
                "Pass a full ref such as refs/heads/<branch>, without '..', '//' or spaces",
                ref=ref,
            )
        if ref in self.config.protected_refs:
            raise refuse(
                "PROTECTED_REF",
                f"{ref} is protected; no caller pushes it",
                "Push a branch, then land it through pr-open and pr-merge",
                ref=ref,
            )
        if self.route in ("cell", "session") and not ref.startswith(QUEUE_PREFIX):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"A {self.route} pushes only to {QUEUE_PREFIX}<branch>, not {ref}",
                f"Push to {QUEUE_PREFIX}<your branch>; the lane pushes the branch after it "
                "validates it",
                ref=ref,
            )
        if not ref.startswith((QUEUE_PREFIX, HEADS_PREFIX, service_refs.HANDOFF_BRANCH_PREFIX)):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"{ref} is neither a branch nor a factory queue/handoff branch ref",
                f"Push to {HEADS_PREFIX}<branch>, {QUEUE_PREFIX}<branch>, or "
                f"{service_refs.HANDOFF_BRANCH_PREFIX}<branch>",
                ref=ref,
            )
        upload = self.upload_or_refuse(repo, bundle, head)
        self.credit(repo, bundle, upload, head)
        current = self.github.ref(repo, ref)
        ref_key = f"{repo}:{ref}"
        pushed_refs = dict(self.state.get("pushedRefs", {}))
        recorded = pushed_refs.get(ref_key)
        pushed_head = recorded.get("head") if isinstance(recorded, dict) else recorded
        pushed_prev = recorded.get("previous") if isinstance(recorded, dict) else None
        pending_entry = (
            recorded.get("pending")
            if isinstance(recorded, dict) and isinstance(recorded.get("pending"), dict)
            else None
        )
        replayed_confirmed = (
            expected_head is not None
            and current is not None
            and current == head
            and pushed_head == head
            and pushed_prev == expected_head
        )
        replayed_pending = (
            expected_head is not None
            and current is not None
            and pending_entry is not None
            and current == head
            and pending_entry.get("head") == head
            and pending_entry.get("previous") == expected_head
        )
        pending_matched = (
            current is not None
            and pending_entry is not None
            and current == head
            and pending_entry.get("head") == head
            and (expected_head is None or pending_entry.get("previous") == expected_head)
        )
        replayed_lease = replayed_confirmed or replayed_pending
        if expected_head is not None and current != expected_head and not replayed_lease:
            raise refuse(
                "HEAD_MOVED",
                f"{ref} is at {current or 'nothing'}, not expected {expected_head}; "
                "nothing was pushed",
                "Read the ref again (fetch it), rebuild the bundle on it and push again",
                head=current,
            )
        branch_name = ref.removeprefix(HEADS_PREFIX)
        owned_for_lease = expected_head is not None and (
            pushed_head == expected_head
            or any(
                p.get("branch") == branch_name
                and self.pull_state(p) == "open"
                and p.get("author") == self.config.bot
                and p.get("head") == expected_head
                for p in self.github.pulls(repo)
            )
        )
        leased_replace = (
            expected_head is not None
            and self.route in ("lane", "owner")
            and ref.startswith(HEADS_PREFIX)
            and current == expected_head
            and owned_for_lease
        )
        replaced_abandoned: str | None = None
        if (
            ref.startswith(HEADS_PREFIX)
            and current not in (None, head)
            and not leased_replace
            and not self._fast_forward(repo, upload, current, head)
        ):
            abandoned = self._abandoned_pull(repo, branch_name, current)
            if abandoned is None:
                raise refuse(
                    "NOT_FAST_FORWARD",
                    f"{ref} is at {current}, which {head} does not contain",
                    f"Merge main and the branch's tip {current} (fetch {ref}) into it, "
                    "validate again and push the new head; or push under a new branch name",
                )
            replaced_abandoned = current
        changed = current != head
        published = []
        if changed:
            self.spend("branch-push")
            self._update_ref_with_pending(
                repo, ref, head, current, ref_key, pushed_refs, pushed_head, pushed_prev
            )
            published = service_reviews.publish_review(self, repo, head, branch=_pushed_branch(ref))
        else:
            if ref.startswith(HEADS_PREFIX) and pending_matched and pending_entry is not None:
                pushed_refs[ref_key] = {
                    "head": head,
                    "previous": pending_entry.get("previous"),
                    "pending": None,
                }
                self.state.put("pushedRefs", pushed_refs)
            # Reconcile any recorded review check whose publication failed on an earlier try.
            published = service_reviews.publish_review(
                self, repo, head, reconcile=True, branch=_pushed_branch(ref)
            )
        self.consume_upload(bundle)
        return success(
            {
                "ref": ref,
                "head": head,
                "changed": changed,
                "by": self.config.bot,
                "checksPublished": published,
                **({"replacedAbandoned": replaced_abandoned} if replaced_abandoned else {}),
            },
            reasoning=f"{ref} {'is now' if changed else 'was already'} {head[:12]}"
            + (
                f", replacing the closed pull request's head {replaced_abandoned[:12]}"
                if replaced_abandoned
                else ""
            ),
        )

    def _abandoned_pull(self, repo: str, branch: str, current: str) -> dict[str, Any] | None:
        """The closed or merged pull request whose head ``branch`` still holds at ``current``,
        when no pull request on ``branch`` is open; None otherwise.

        Such a branch is what a closed attempt left behind. The lane may replace it with a
        validated head that does not contain it (lushly-dev/afd#4626): GitHub keeps the closed
        pull request's head under ``refs/pull/<n>/head``, so nothing is lost. Only the lane and
        the owner may, the push is still leased on ``current``, and a branch with an open pull
        request, or one that moved past the closed head, is never replaced this way.
        """
        if self.route not in ("lane", "owner"):
            return None
        # Read by branch, not from the repository's recent pull requests: a leftover branch
        # is often older than the most recent closed ones.
        on_branch = self.github.branch_pulls(repo, branch)
        if any(self.pull_state(p) == "open" for p in on_branch):
            return None
        # Only the factory's or the owner's own attempt: another person's closed pull request
        # could not be reopened once its branch moved.
        authors = (self.config.bot, self.config.owner)
        return next(
            (p for p in on_branch if p.get("head") == current and p.get("author") in authors),
            None,
        )

    def _update_ref_with_pending(  # noqa: PLR0913 - ref update state from branch_push
        self,
        repo: str,
        ref: str,
        head: str,
        current: str | None,
        ref_key: str,
        pushed_refs: dict[str, Any],
        pushed_head: str | None,
        pushed_prev: str | None,
    ) -> None:
        """Persist a pending transition separately from the last confirmed head, apply the ref
        update, and restore the prior record on any definitive rejection (reserving pending
        reconciliation strictly for post-send ambiguous failures)."""
        prior_pushed = pushed_refs.get(ref_key)

        def _restore() -> None:
            if not ref.startswith(HEADS_PREFIX):
                return
            if prior_pushed is None:
                pushed_refs.pop(ref_key, None)
            else:
                pushed_refs[ref_key] = prior_pushed
            self.state.put("pushedRefs", pushed_refs)

        if ref.startswith(HEADS_PREFIX):
            pushed_refs[ref_key] = {
                "head": pushed_head,
                "previous": pushed_prev,
                "pending": {"head": head, "previous": current},
            }
            self.state.put("pushedRefs", pushed_refs)
        try:
            self.github.update_ref(repo, ref, head, current)
        except HeadMoved as moved:
            _restore()
            raise refuse(
                "HEAD_MOVED",
                f"{ref} moved to {moved.head or 'nothing'} during the push; nothing was pushed",
                "Read the ref again (fetch it), rebuild the bundle on it and push again",
                head=moved.head,
            ) from None
        except GitHubRefused:
            _restore()
            raise
        except GitHubUnavailable as exc:
            if not exc.sent:
                _restore()
            raise
        if ref.startswith(HEADS_PREFIX):
            pushed_refs[ref_key] = {"head": head, "previous": current, "pending": None}
            self.state.put("pushedRefs", pushed_refs)

    def ref_publish(
        self, repo: str, ref: str, files: dict[str, str], message: str
    ) -> CommandResult[Any]:
        return service_refs.ref_publish(self, repo, ref, files, message)

    def ref_delete(
        self, repo: str, ref: str, expected_head: str | None = None
    ) -> CommandResult[Any]:
        return service_refs.ref_delete(self, repo, ref, expected_head)

    def pr_open(
        self,
        repo: str,
        branch: str,
        title: str,
        body: str,
        closes: list[int],
        base: str = "main",
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.text(branch=branch, base=base, title=title, body=body)
        if not ref_is_well_formed(f"{HEADS_PREFIX}{branch}"):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"{branch} is not a well-formed branch name",
                "Pass the branch's name as git spells it, without '..', '//', '#', '%' or spaces",
                branch=branch,
            )
        if not ref_is_well_formed(f"{HEADS_PREFIX}{base}"):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"{base} is not a well-formed base branch name",
                "Pass the base branch name as git spells it, without '..', '//', '#', '%' "
                "or spaces",
                base=base,
            )
        if CLOSING_KEYWORD.search(body):
            raise refuse(
                "CLOSING_KEYWORD_IN_BODY",
                "The body holds a closing keyword; the gateway writes those from closes[]",
                "Remove 'Closes #N' (and fixes, resolves) from the body and pass the issues "
                "in closes",
            )
        if self.github.ref(repo, f"{HEADS_PREFIX}{branch}") is None:
            raise refuse(
                "NO_BRANCH",
                f"{branch} is not on GitHub",
                "Push the branch first with branch-push, then call pr-open again",
            )
        self.claim_lost(repo, closes, branch)
        full = body.rstrip() + "".join(f"\n\nCloses #{n}" for n in closes[:1])
        full += "".join(f"\nCloses #{n}" for n in closes[1:])
        existing = next(
            (
                p
                for p in self.github.pulls(repo)
                if p.get("branch") == branch
                and p.get("base", "main") == base
                and self.pull_state(p) == "open"
            ),
            None,
        )
        if existing is not None:
            if existing.get("author") != self.config.bot:
                raise refuse(
                    "NOT_GATEWAY_PR",
                    f"Pull request {existing['number']} for {branch} was not opened by the gateway",
                    "Ask the owner to close it or take it over; the gateway updates only the "
                    "pull requests it opened",
                    number=existing["number"],
                )
            changed = (existing.get("title"), existing.get("body")) != (title, full)
            if changed:
                self.spend("pr-open")
                self.github.update_pull(repo, existing["number"], title=title, body=full)
            return success(
                self._opened(existing["number"], False, changed, closes),
                reasoning=f"Pull request {existing['number']} "
                f"{'updated' if changed else 'already open'}",
            )
        self.spend("pr-open")
        number = self.github.create_pull(repo, branch, title, full, base=base)
        return success(self._opened(number, True, False, closes), reasoning=f"Opened {number}")

    def _opened(
        self, number: int, created: bool, updated: bool, closes: list[int]
    ) -> dict[str, Any]:
        return {
            "number": number,
            "created": created,
            "updated": updated,
            "closes": closes,
            "author": self.config.bot,
        }

    def verification_record(
        self, repo: str, head: str, result: str, summary: str
    ) -> CommandResult[Any]:
        self.repo(repo)
        self.text(summary=summary)
        if not self.github.has_commit(repo, head):
            raise refuse(
                "NOT_FOUND",
                f"{head} is not the head of any branch or pull request on GitHub",
                "Push the head with branch-push first, then record its validation",
            )
        conclusion = "success" if result == "passed" else "failure"
        self.spend("verification-record")
        check = {"name": VERIFICATION, "conclusion": conclusion, "summary": summary}
        # A failure is kept before GitHub hears of it and a pass only after GitHub has it, so a
        # write that fails part way can only leave a head less validated than it is.
        if conclusion == "failure":
            self._keep_verification(repo, head, conclusion)
        self.github.create_check_run(repo, head, check)
        if conclusion == "success":
            self._keep_verification(repo, head, conclusion)
        return success(
            {"check": {"name": VERIFICATION, "conclusion": conclusion}, "head": head},
            reasoning=f"Recorded {result} for {head[:12]}",
        )

    def _keep_verification(self, repo: str, head: str, conclusion: str) -> None:
        now = self.now()
        kept = {
            key: row
            for key, row in self.state.get("verifications", {}).items()
            if self._recent(row, now)
        }
        kept[_verification_key(repo, head)] = {"conclusion": conclusion, "at": iso(now)}
        self.state.put("verifications", kept)

    @staticmethod
    def _recent(row: dict[str, Any], now: datetime) -> bool:
        at = parse_time(row.get("at"))
        return at is not None and at > now - timedelta(days=VERIFICATION_DAYS)

    def validated(self, repo: str, head: str) -> bool:
        """Whether the latest validation recorded for ``head`` passed. The gateway's own record
        decides, since only the gateway writes ``factory/verification`` and GitHub's list of
        check runs can miss one created a second earlier (#2401). GitHub's list answers for a
        head the gateway kept no record of, or one recorded ``VERIFICATION_DAYS`` or more ago."""
        own = self.state.get("verifications", {}).get(_verification_key(repo, head))
        if own is not None and self._recent(own, self.now()):
            return bool(own["conclusion"] == "success")
        runs = [
            run
            for run in self.github.check_runs(repo, head)
            if run["name"] == VERIFICATION and run.get("app") == self.config.bot
        ]
        return bool(runs) and runs[-1].get("conclusion") == "success"

    def pr_merge(
        self, repo: str, number: int, head: str, cancel: bool, *, enqueue_only: bool = False
    ) -> CommandResult[Any]:
        return service_merge.pr_merge(self, repo, number, head, cancel, enqueue_only=enqueue_only)

    def pr_dequeue(self, repo: str, number: int, head: str) -> CommandResult[Any]:
        return service_merge.pr_dequeue(self, repo, number, head)

    def _queued(self, pull: dict[str, Any], *, changed: bool) -> dict[str, Any]:
        return service_merge.queued(pull, changed=changed)

    def _fast_forward(self, repo: str, upload: dict[str, Any], current: str, head: str) -> bool:
        """Whether ``head`` contains ``current``, so the push only moves the branch forward.
        Decided from git's history, never from what the bundle lists."""
        if self._contains is not None:
            return self._contains(repo, head, current)
        return current in set(upload.get("ancestors", []))

    def consume_upload(self, bundle: str) -> None:
        """Mark the upload consumed so completed pushes do not exhaust MAX_LIVE_UPLOADS while
        keeping the upload record readable for idempotent retries until expiry."""
        uploads_map = dict(self.state.get("uploads", {}))
        if bundle in uploads_map and not uploads_map[bundle].get("consumed"):
            uploads_map[bundle] = {**uploads_map[bundle], "consumed": True}
            self.state.put("uploads", uploads_map)

    def upload_or_refuse(self, repo: str, bundle: str, head: str) -> dict[str, Any]:
        """The caller's own live upload ``bundle`` for ``repo``, which carries ``head``."""
        upload: dict[str, Any] | None = self.state.get("uploads", {}).get(bundle)
        expires = parse_time(upload.get("expiresAt")) if upload else None
        if upload is None or (expires and expires <= self.now()):
            raise refuse(
                "UPLOAD_NOT_FOUND",
                f"No live upload {bundle}; an upload lasts an hour",
                "Upload the bundle to POST /uploads on this route and pass the id it returns",
            )
        if upload.get("repo", repo) != repo:
            raise refuse(
                "UPLOAD_NOT_FOUND",
                f"Upload {bundle} is for {upload['repo']}, not {repo}",
                f"Upload the bundle to /uploads?repo={repo} and pass that id",
            )
        self._owns_upload(bundle, upload)
        if head not in upload.get("heads", []):
            raise refuse(
                "HEAD_NOT_IN_BUNDLE",
                f"Bundle {bundle} does not contain {head}; nothing was pushed",
                "Create the bundle from the head you push (git bundle create <file> <branch>), "
                "upload it and call again",
            )
        return upload

    def _owns_upload(self, bundle: str, upload: dict[str, Any]) -> None:
        """An upload is pushed by the route and caller that made it; the owner may push any."""
        if self.route == "owner":
            return
        caller = getattr(current_call().actor, "id", None) if current_call() else None
        made_by = (upload.get("route", self.route), upload.get("by", caller))
        if made_by != (self.route, caller):
            raise refuse(
                "UPLOAD_NOT_FOUND",
                f"Upload {bundle} was made by another caller; nothing was pushed",
                "Upload your own bundle on your route and push with the id it returns",
            )

    def credit(self, repo: str, bundle: str, upload: dict[str, Any], head: str) -> None:
        """Refuse a push that would add a commit someone other than the owner authored.

        The upload route reads the bundle's commits and their authors from the bundle itself,
        never from the caller. A commit already on main (its history, others' merged work) is
        not this push's to credit; one on any other branch, queue ref or fork is.
        """
        commits = upload.get("commits")
        if commits is None or (
            head not in {commit.get("sha") for commit in commits}
            and not self.github.on_main(repo, head)
        ):
            raise refuse(
                "UPLOAD_INCOMPLETE",
                f"Upload {bundle} does not list the commits that lead to {head}; nothing was "
                "pushed",
                "Upload the bundle again through POST /uploads, which reads its commits and "
                "their authors from the bundle",
            )
        for commit in commits:
            email = commit.get("authorEmail", "")
            if self.config.is_owner_email(email) or self.github.on_main(repo, commit["sha"]):
                continue
            raise refuse(
                "COMMIT_AUTHOR_NOT_OWNER",
                f"Commit {commit['sha'][:12]} is authored by {email or 'no email'}, not the "
                "owner; nothing was pushed",
                "Make the owner the author (git commit --amend --reset-author, or git rebase "
                "<base> --exec 'git commit --amend --no-edit --reset-author') and list an agent "
                "that helped as an 'Assisted-by:' trailer; then bundle, upload and push again",
                sha=commit["sha"],
            )

    def pr_revert(self, repo: str, numbers: list[int], reason: str) -> CommandResult[Any]:
        return service_merge.pr_revert(self, repo, numbers, reason)

    def workflow_rerun(
        self, repo: str, number: int, head: str, run_ids: list[int]
    ) -> CommandResult[Any]:
        return service_workflow.workflow_rerun(self, repo, number, head, run_ids)

    def variable_set(self, repo: str, name: str, value: str) -> CommandResult[Any]:
        self.repo(repo)
        if name not in self.config.allowed_variables:
            raise refuse(
                "VARIABLE_NOT_ALLOWED",
                f"{name} is not a variable the gateway sets",
                f"Set one of: {', '.join(self.config.allowed_variables)}",
            )
        self.text(value=value)
        previous = self.github.variable(repo, name)
        if previous != value:
            self.spend("variable-set")
            self.github.set_variable(repo, name, value)
        return success(
            {"name": name, "value": value, "previous": previous},
            reasoning=f"{name} is {value}",
        )


def _verification_key(repo: str, head: str) -> str:
    return f"{repo.lower()}@{head.lower()}"


def _time_or_none(value: str) -> datetime | None:
    """``value`` as a time with its zone, or None when it is not one."""
    try:
        at = parse_time(value)
    except ValueError:
        return None
    return at if at is not None and at.tzinfo is not None else None
