"""GitHub port for the real world: writes and gateway reads through the factory gateway,
plus read-only ``gh`` where no gateway read exists yet. Nothing falls back to ``gh`` for
a write.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any, cast

from botcore_factory.claims import Claim
from botcore_factory.github_rerun import GitHubRerunMixin, _latest_check_run
from botcore_factory.labels import ACCEPTED, acceptance_from, author_identity
from botcore_factory.real_gateway import (
    GatewayBridge,
    GatewayClient,
    HeartbeatBridge,
    strip_closing_lines,
)
from botcore_factory.real_run import Run, parse_json
from botcore_factory.world import (
    Comment,
    GatewayError,
    GatewayUnavailable,
    Issue,
    IssueNotFound,
    MergeProgress,
    PrChange,
    PullRequest,
    QueueEntry,
    WorldError,
)

READ_LIMIT = 2000  # Issues or PRs per read; a read that reaches it may be cut short.
AUTHOR_BATCH = 100  # Issues per GraphQL author read.
_ISSUE_URL = re.compile(r"^https://github\.com/([^/]+)/([^/]+)/issues/(\d+)$")
_AUTHOR_FIELDS = "__typename login ... on User { databaseId } ... on Bot { databaseId }"
ISSUE_FIELDS = "number,title,state,labels,assignees,createdAt,author,url,parent"
_GITHUB_ORIGIN = re.compile(
    r"^(?:https?://(?:[^/@\s]+@)?github\.com/|ssh://(?:[^/@\s]+@)?github\.com/"
    r"|(?:[^/@\s:]+@)?github\.com:)"
    r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$",
    re.IGNORECASE,
)


def _issue(raw: dict[str, Any]) -> Issue:
    return Issue(
        number=raw["number"],
        title=raw.get("title", ""),
        labels=tuple(label["name"] for label in raw.get("labels") or []),
        assignees=tuple(person["login"] for person in raw.get("assignees") or []),
        created_at=raw.get("createdAt", ""),
        state=raw.get("state", "OPEN"),
        author=author_identity(raw.get("author")),
        parent=_local_parent(raw),
    )


def _rest_author(actor: Any) -> dict[str, Any] | None:
    """A GraphQL actor with its login spelt as REST spells it (a bot's with ``[bot]``), or None."""
    if not isinstance(actor, dict) or not isinstance(actor.get("login"), str):
        return None
    login = actor["login"]
    if actor.get("__typename") == "Bot" and not login.endswith("[bot]"):
        login = f"{login}[bot]"
    return {**actor, "login": login}


def with_authors(run: Run, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows with each author replaced by GraphQL's, which carries the actor type and the
    numeric id ``gh --json author`` leaves out (#4168), as scripts/issue-labels.mjs reads them.
    An author GraphQL did not give, or a row whose URL names no issue, is left with none, which
    reads as outside; a failed read raises WorldError."""
    by_repository: dict[tuple[str, str], list[int]] = {}
    for row in rows:
        found = _ISSUE_URL.match(str(row.get("url") or ""))
        if found:
            by_repository.setdefault((found[1], found[2]), []).append(int(found[3]))
    authors: dict[str, dict[str, Any] | None] = {}
    for (owner, name), numbers in by_repository.items():
        for start in range(0, len(numbers), AUTHOR_BATCH):
            batch = numbers[start : start + AUTHOR_BATCH]
            fields = " ".join(
                f"i{n}: issue(number: {n}) {{ author {{ {_AUTHOR_FIELDS} }} }}" for n in batch
            )
            query = (
                "query($owner: String!, $name: String!) { "
                f"repository(owner: $owner, name: $name) {{ {fields} }} }}"
            )
            data = parse_json(
                run(
                    [
                        "gh",
                        "api",
                        "graphql",
                        "-f",
                        f"query={query}",
                        "-f",
                        f"owner={owner}",
                        "-f",
                        f"name={name}",
                    ]
                ),
                "gh api graphql",
            )
            repository = ((data or {}).get("data") or {}).get("repository") or {}
            for n in batch:
                issue = repository.get(f"i{n}") or {}
                authors[f"{owner}/{name}#{n}"] = _rest_author(issue.get("author"))
    out = []
    for row in rows:
        found = _ISSUE_URL.match(str(row.get("url") or ""))
        key = f"{found[1]}/{found[2]}#{found[3]}" if found else None
        out.append({**row, "author": authors.get(key) if key else None})
    return out


def _local_parent(raw: dict[str, Any]) -> int | None:
    """The parent's number when it is an issue of the same repository, else None, as
    scripts/issue-labels.mjs reads it: a number alone would match another repository's epic."""
    parent = raw.get("parent") or {}

    def repository(url: Any) -> str | None:
        return re.sub(r"/issues/\d+$", "", url).lower() if isinstance(url, str) else None

    own = repository(raw.get("url"))
    if own is None or repository(parent.get("url")) != own:
        return None
    return _parent_number(parent.get("number"))


def _parent_number(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _origin_url(run: Run, cwd: str | None = None) -> str | None:
    prefix = ["git", "-C", cwd] if cwd else ["git"]
    try:
        url = run([*prefix, "remote", "get-url", "origin"]).strip()
    except WorldError:
        return None
    return url or None


def _parse_github_origin(url: str | None) -> str | None:
    if not url:
        return None
    matched = _GITHUB_ORIGIN.search(url)
    return matched.group(1) if matched else None


def _origin_repo(run: Run, cwd: str | None = None) -> str | None:
    return _parse_github_origin(_origin_url(run, cwd))


def _gateway_check_state(checks: Sequence[dict[str, Any]], name: str) -> str | None:
    mine = [run for run in checks if run.get("name") == name]
    if not mine:
        return None
    latest = mine[-1]
    if latest.get("status") != "completed":
        return "pending"
    conclusion = latest.get("conclusion")
    if conclusion == "success":
        return "success"
    return "cancelled" if conclusion in ("cancelled", "stale", "skipped") else "failure"


class GhGitHub(GitHubRerunMixin):
    """GitHub through the factory gateway (writes and gateway reads) and read-only ``gh``
    where no gateway read exists yet. Nothing falls back to ``gh`` for a write."""

    def __init__(
        self,
        run: Run,
        *,
        gateway: GatewayBridge | GatewayClient | None = None,
        heartbeat_client: GatewayClient | None = None,
        repository: str | None = None,
    ) -> None:
        self.run = run
        self._gateway = gateway if isinstance(gateway, GatewayBridge) else GatewayBridge(gateway)
        self._heartbeat = HeartbeatBridge(heartbeat_client)
        self._repository: str | None = repository
        self._stall_details: dict[tuple[int, str], dict[str, Any]] = {}
        self._wake_active_cache: tuple[float, frozenset[str]] | None = None

    @property
    def has_gateway_events(self) -> bool:
        return True

    def on_lane_route(self) -> bool:
        """Whether the lane itself is calling the gateway."""
        return self._gateway.route() == "lane"

    def repository(self) -> str:
        if self._repository is None:
            try:
                data = parse_json(
                    self.run(["gh", "repo", "view", "--json", "nameWithOwner"]), "gh repo"
                )
                self._repository = data["nameWithOwner"]
            except WorldError:
                found = _origin_repo(self.run)
                if not found:
                    raise
                self._repository = found
        return self._repository

    def list_issues(self) -> list[Issue]:
        rows = parse_json(
            self.run(
                [
                    "gh",
                    "issue",
                    "list",
                    # The repository get_issue reads too, whatever GH_REPO says (#4343).
                    "--repo",
                    self.repository(),
                    "--state",
                    "open",
                    "--limit",
                    str(READ_LIMIT),
                    "--json",
                    ISSUE_FIELDS,
                ]
            ),
            "gh issue list",
        )
        if len(rows) >= READ_LIMIT:
            raise WorldError(f"gh returned {len(rows)} issues, the read limit; the list may be cut")
        return [_issue(row) for row in with_authors(self.run, rows)]

    def get_issue(self, number: int) -> Issue:
        try:
            data = self._gateway.call("issue-get", {"repo": self.repository(), "number": number})
        except GatewayError as exc:
            # The gateway answers NOT_FOUND for a number with no issue and for a deleted one.
            if exc.code == "NOT_FOUND":
                raise IssueNotFound(number, exc.error_message) from exc
            raise
        # A read of another issue would lend this one its labels and acceptance (#4343).
        if type(data.get("number")) is not int or data["number"] != number:
            raise WorldError(f"issue-get for issue {number} answered for {data.get('number')!r}")
        return Issue(
            number=number,
            title=str(data.get("title", "")),
            labels=tuple(str(label) for label in data.get("labels") or ()),
            assignees=tuple(str(person) for person in data.get("assignees") or ()),
            created_at=str(data.get("createdAt") or ""),
            state=str(data.get("state", "open")).upper(),
            # The gateway reports {login, type, association}, a login spelt as REST spells it.
            author=author_identity(data.get("author")),
            # With the label on, a gateway that does not date it gives an acceptance that does
            # not count: the issue is held rather than trusted on an undated label.
            acceptance=(
                acceptance_from(data.get("accepted"))
                if ACCEPTED in (data.get("labels") or ())
                else None
            ),
            # The gateway's issue-get reports the parent as its number.
            parent=_parent_number(data.get("parent")),
        )

    def comments(self, number: int) -> list[Comment]:
        repo = self.repository()
        out: list[Comment] = []
        cursor: str | None = None
        while True:
            args: dict[str, Any] = {"repo": repo, "number": number, "limit": 100}
            if cursor is not None:
                args["cursor"] = cursor
            data = self._gateway.call("comment-list", args)
            for item in data.get("comments") or ():
                out.append(
                    Comment(
                        str(item.get("id", "")),
                        str(item.get("text", "")),
                        str(item.get("author") or ""),
                        str(item.get("at") or ""),
                    )
                )
            next_cursor = data.get("nextCursor")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = str(next_cursor)
        return out

    def list_claims(self, stale: bool | None = None) -> dict[int, Claim]:
        args: dict[str, Any] = {"repo": self.repository()}
        if stale is not None:
            args["stale"] = stale
        data = self._gateway.call("claim-list", args)
        claims: dict[int, Claim] = {}
        for row in data.get("claims") or ():
            holder = row.get("holder") or {}
            branch = str(holder.get("branch") or "")
            machine = str(holder.get("machine") or "")
            lease = str(row.get("leaseUntil") or "")
            if branch and machine and lease:
                claims[int(row["number"])] = Claim(branch, machine, lease)
        return claims

    def claim_issues(
        self,
        numbers: Sequence[int],
        branch: str,
        machine: str,
        lease_hours: float | None = None,
    ) -> bool:
        args: dict[str, Any] = {
            "repo": self.repository(),
            "numbers": [int(n) for n in numbers],
            "holder": {"branch": branch, "machine": machine},
        }
        if lease_hours is not None:
            args["lease_hours"] = float(lease_hours)
        self._gateway.call("issue-claim", args)
        return True

    def release_issue(self, number: int, branch: str, machine: str, reason: str) -> bool:
        self._gateway.call(
            "issue-release",
            {
                "repo": self.repository(),
                "number": int(number),
                "holder": {"branch": branch, "machine": machine},
                "reason": reason,
            },
        )
        return True

    def edit_labels(self, number: int, add: Sequence[str] = (), remove: Sequence[str] = ()) -> None:
        self._gateway.call(
            "issue-label",
            {
                "repo": self.repository(),
                "number": int(number),
                "add": list(add),
                "remove": list(remove),
            },
        )

    def assign_issue(self, number: int, assignee: str = "@me") -> None:
        self._gateway.call(
            "issue-set",
            {
                "repo": self.repository(),
                "number": int(number),
                "add_assignees": [assignee],
            },
        )

    def add_comment(self, number: int, body: str) -> Comment:
        data = self._gateway.call(
            "issue-comment",
            {"repo": self.repository(), "number": int(number), "body": body},
        )
        url = str(data.get("url") or "")
        comment_id = url.rsplit("#issuecomment-", 1)[-1] if "#issuecomment-" in url else url
        return Comment(comment_id, body, "", "")

    def open_pull_requests(self) -> list[PullRequest]:
        rows = parse_json(
            self.run(
                [
                    "gh",
                    "pr",
                    "list",
                    # The repository the issues are read from, whatever GH_REPO says (#4343).
                    "--repo",
                    self.repository(),
                    "--state",
                    "open",
                    "--limit",
                    str(READ_LIMIT),
                    "--json",
                    "number,headRefName,baseRefName,isCrossRepository,author,"
                    "closingIssuesReferences",
                ]
            ),
            "gh pr list",
        )
        if len(rows) >= READ_LIMIT:
            raise WorldError(f"gh returned {len(rows)} PRs, the read limit; the list may be cut")
        repository = self.repository().lower()
        pulls = []
        for row in rows:
            local, foreign = _split_closing_refs(row.get("closingIssuesReferences"), repository)
            pulls.append(
                PullRequest(
                    row["number"],
                    row.get("headRefName", ""),
                    local,
                    base=row.get("baseRefName", ""),
                    cross_repository=bool(row.get("isCrossRepository")),
                    by_bot=bool((row.get("author") or {}).get("is_bot")),
                    foreign_closes=foreign,
                )
            )
        return pulls

    def get_variable(self, name: str) -> str | None:
        try:
            return self.run(["gh", "variable", "get", name]).strip()
        except WorldError as exc:
            if "not found" in str(exc).lower():
                return None
            raise

    def set_variable(self, name: str, value: str) -> None:
        self._gateway.call(
            "variable-set",
            {"repo": self.repository(), "name": name, "value": value},
        )

    def signed_in(self) -> bool:
        try:
            self.run(["gh", "auth", "status"])
        except WorldError:
            return False
        return True

    def gateway_ready(self) -> bool:
        try:
            self._gateway.call("gateway-status")
        except (GatewayError, WorldError):
            return False
        return True

    def required_checks(self, branch: str) -> list[str]:
        """Required status checks from branch protection and from rulesets, together."""
        repository = self.repository()
        checks: set[str] = set()
        try:
            raw = self.run(
                [
                    "gh",
                    "api",
                    f"repos/{repository}/branches/{branch}/protection/required_status_checks",
                ]
            )
            checks |= set(parse_json(raw, "gh api").get("contexts") or [])
        except WorldError as exc:
            if "404" not in str(exc) and "not protected" not in str(exc).lower():
                raise
        rules = parse_json(
            self.run(["gh", "api", f"repos/{repository}/rules/branches/{branch}"]), "gh"
        )
        for rule in rules:
            if rule.get("type") == "required_status_checks":
                for check in (rule.get("parameters") or {}).get("required_status_checks", []):
                    checks.add(check.get("context", ""))
        return sorted(name for name in checks if name)

    def comment_pr(self, pr: int, body: str) -> None:
        self._gateway.call(
            "issue-comment",
            {"repo": self.repository(), "number": int(pr), "body": body},
        )

    def sync_pr_review_parts(self, pr: int, parts: Sequence[str]) -> dict[str, Any]:
        return self._gateway.call(
            "pr-review-parts",
            {"repo": self.repository(), "number": int(pr), "parts": list(parts)},
        )

    def missing_review_parts_capabilities(self) -> tuple[str, ...]:
        from botcore_factory.review_parts import missing_review_parts_capabilities_from_catalog

        try:
            catalog = self._gateway.catalog()
        except GatewayError as exc:
            if exc.code == "NOT_FOUND":
                return ("draft", "pr-review-parts")
            raise
        try:
            return missing_review_parts_capabilities_from_catalog(catalog)
        except ValueError as exc:
            raise GatewayUnavailable(str(exc)) from exc

    def open_pr_number(self, branch: str, base: str = "main") -> int | None:
        info = self._open_pr_info(branch, base)
        return info[0] if info is not None else None

    def _open_pr_info(self, branch: str, base: str) -> tuple[int, str] | None:
        found = parse_json(
            self.run(
                [
                    "gh",
                    "pr",
                    "list",
                    "--head",
                    branch,
                    "--base",
                    base,
                    "--state",
                    "open",
                    "--json",
                    "number,title,isCrossRepository",
                ]
            ),
            "gh pr list",
        )
        # A fork's branch of the same name is not the lane's.
        own = [pr for pr in found if not pr.get("isCrossRepository")]
        if not own:
            return None
        return int(own[0]["number"]), str(own[0].get("title") or branch)

    def set_open_pr_body(
        self,
        branch: str,
        body: str,
        base: str = "main",
        *,
        title: str | None = None,
        closes: Sequence[int] | None = None,
        ready: bool = False,
    ) -> int | None:
        info = self._open_pr_info(branch, base)
        if info is None:
            return None
        _number, existing_title = info
        clean_body, resolved_closes = strip_closing_lines(body, closes)
        args: dict[str, Any] = {
            "repo": self.repository(),
            "branch": branch,
            "base": base,
            "title": title or existing_title,
            "body": clean_body,
            "closes": resolved_closes,
        }
        if ready:
            args["draft"] = False
        data = self._gateway.call("pr-open", args)
        return int(data["number"])

    def open_pr(
        self,
        branch: str,
        title: str,
        body: str,
        base: str = "main",
        closes: Sequence[int] | None = None,
        *,
        draft: bool | None = None,
    ) -> int:
        clean_body, resolved_closes = strip_closing_lines(body, closes)
        args: dict[str, Any] = {
            "repo": self.repository(),
            "branch": branch,
            "base": base,
            "title": title,
            "body": clean_body,
            "closes": resolved_closes,
        }
        if draft is not None:
            args["draft"] = draft
        data = self._gateway.call("pr-open", args)
        return int(data["number"])

    def record_verification(self, head: str, passed: bool, summary: str) -> None:
        self._gateway.call(
            "verification-record",
            {
                "repo": self.repository(),
                "head": head,
                "result": "passed" if passed else "failed",
                "summary": summary,
            },
        )

    def record_review(self, branch: str, head: str, lanes: list[dict[str, Any]]) -> dict[str, Any]:
        data = self._gateway.call(
            "review-record",
            {"repo": self.repository(), "branch": branch, "head": head, "lanes": lanes},
        )
        return dict(data.get("record") or {})

    def review_get(self, head: str) -> dict[str, Any] | None:
        try:
            return self._gateway.call("review-get", {"repo": self.repository(), "head": head})
        except GatewayError as exc:
            if exc.code == "NOT_FOUND":
                return None
            raise

    def check_status(self, pr: int, name: str, head: str) -> str:
        """The check run (else the commit status) called ``name`` on ``head`` itself.

        Uses gateway ``pr-status`` when ``head`` is the PR's head and ``name`` appears in its
        check runs (preserving ``stalled`` from ``requiredCheck`` so a GitHub Actions outage
        pauses the lane without ejecting, #3471); falls back to read-only ``gh api`` for
        merge-queue group commits (whose SHA differs from the PR's head) or legacy commit
        statuses.
        """
        data = self._gateway.call("pr-status", {"repo": self.repository(), "number": int(pr)})
        if str(data.get("head") or "") == head and "checks" in data:
            required = data.get("requiredCheck")
            if isinstance(required, dict) and required.get("name") == name:
                state = required.get("state")
                if state == "stalled":
                    key = (int(pr), head)
                    self._stall_details.pop(key, None)
                    self._stall_details[key] = dict(required)
                    while len(self._stall_details) > 256:
                        self._stall_details.pop(next(iter(self._stall_details)))
                    return "stalled"
                self._stall_details.pop((int(pr), head), None)
            found = _gateway_check_state(data.get("checks") or (), name)
            if found is not None:
                return found
            if isinstance(required, dict) and required.get("name") == name:
                state = required.get("state")
                if state == "passed":
                    return "success"
                if state == "failed":
                    return "failure"
                if state == "running":
                    return "pending"
            # Check runs did not name ``name``; check read-only commit statuses if available.
            return self._commit_status_only(head, name)
        return self._gh_check_status(head, name)

    def check_stall_detail(self, pr: int, head: str) -> dict[str, Any] | None:
        """Return the last gateway ``requiredCheck`` stall detail observed for ``(pr, head)``."""
        found = self._stall_details.get((int(pr), head))
        return dict(found) if found is not None else None

    def gateway_events(
        self,
        consumer: str,
        kinds: Sequence[str],
        *,
        timeout_ms: int = 0,
        peek: bool = False,
        ack_ids: Sequence[str] | None = None,
        target: str | None = None,
    ) -> list[dict[str, Any]]:
        """Read unseen gateway events for ``consumer`` via ``gateway-wait`` (G3, #3471)."""
        args: dict[str, Any] = {
            "repo": self.repository(),
            "consumer": consumer,
            "kinds": list(kinds),
            "timeout_ms": int(timeout_ms),
        }
        if peek:
            args["peek"] = True
        if ack_ids:
            args["ack_ids"] = [str(eid) for eid in ack_ids]
        if target:
            args["target"] = target
        data = self._gateway.call("gateway-wait", args)
        events = data.get("events")
        return [dict(e) for e in events if isinstance(e, dict)] if isinstance(events, list) else []

    def gateway_wake_active(self, kind: str = "owner-commented") -> bool:
        """Whether the gateway's own coalesced webhook wake is enabled, configured, and handles
        ``kind``."""
        import time

        now = time.monotonic()
        cached = self._wake_active_cache
        if cached is not None and now - cached[0] < 60.0:
            return kind in cached[1]
        try:
            data = self._gateway.call("gateway-status", {})
        except WorldError:
            return False
        wake = data.get("wake")
        active_kinds: frozenset[str] = frozenset()
        if isinstance(wake, dict) and wake.get("enabled") and wake.get("configured"):
            raw_kinds = wake.get("kinds")
            if isinstance(raw_kinds, list):
                active_kinds = frozenset(str(k) for k in raw_kinds if isinstance(k, str))
        self._wake_active_cache = (now, active_kinds)
        return kind in active_kinds

    def _commit_status_only(self, head: str, name: str) -> str:
        repository = self.repository()
        raw = self.run(
            [
                "gh",
                "api",
                f"repos/{repository}/commits/{head}/status",
                "--paginate",
                "--slurp",
            ]
        )
        if not raw.strip():
            return "missing"
        parsed = parse_json(raw, "gh api status")
        pages = parsed if isinstance(parsed, list) else [parsed]
        for page in pages:
            if not isinstance(page, dict):
                continue
            for status in page.get("statuses", []):
                if status.get("context") == name:
                    state = status.get("state")
                    return {"success": "success", "pending": "pending"}.get(state, "failure")
        return "missing"

    def _gh_check_status(self, head: str, name: str) -> str:
        repository = self.repository()
        runs = parse_json(
            self.run(["gh", "api", f"repos/{repository}/commits/{head}/check-runs?per_page=100"]),
            "gh api check-runs",
        ).get("check_runs", [])
        mine = [run for run in runs if run.get("name") == name]
        if mine:
            latest = _latest_check_run(mine)
            if latest.get("status") != "completed":
                return "pending"
            conclusion = latest.get("conclusion")
            if conclusion == "success":
                return "success"
            return "cancelled" if conclusion in ("cancelled", "stale", "skipped") else "failure"
        return self._commit_status_only(head, name)

    def merge_pr(self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None) -> None:
        """Merge or queue ``pr`` at ``head`` through gateway ``pr-merge``."""
        payload: dict[str, Any] = {"repo": self.repository(), "number": int(pr), "head": head}
        if allowed_closes is not None:
            payload["allowed_closes"] = [int(n) for n in allowed_closes]
        self._gateway.call("pr-merge", payload)

    def pr_state(self, pr: int) -> str:
        data = self._gateway.call("pr-status", {"repo": self.repository(), "number": int(pr)})
        return str(data.get("state", "open")).upper()

    def enqueue_pr(
        self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None
    ) -> None:
        """Add ``pr`` to its base's merge queue at ``head`` through gateway ``pr-merge``
        with ``enqueue_only=True`` (never enables auto-merge)."""
        payload: dict[str, Any] = {
            "repo": self.repository(),
            "number": int(pr),
            "head": head,
            "enqueue_only": True,
        }
        if allowed_closes is not None:
            payload["allowed_closes"] = [int(n) for n in allowed_closes]
        self._gateway.call("pr-merge", payload)

    def finalize_merged_pr(self, pr: int, head: str) -> None:
        """Run gateway ``pr-merge``'s idempotent post-merge cleanup on an already-merged PR."""
        self._gateway.call(
            "pr-merge",
            {"repo": self.repository(), "number": int(pr), "head": head},
        )

    def merge_progress(self, pr: int) -> MergeProgress:
        """Read the PR's merge state and merge-queue entry through gateway ``pr-status``."""
        data = self._gateway.call("pr-status", {"repo": self.repository(), "number": int(pr)})
        raw_mq = data.get("mergeQueue")
        mq: dict[str, Any] = raw_mq if isinstance(raw_mq, dict) else {}
        raw_removed = mq.get("removed")
        removed: dict[str, Any] = raw_removed if isinstance(raw_removed, dict) else {}
        return MergeProgress(
            state=str(data.get("state", "open")).upper(),
            head=str(data.get("head") or ""),
            queue_required=bool(mq.get("required")),
            queued=bool(mq.get("queued")),
            waiting=bool(data.get("autoMerge")),
            queue_state=str(mq.get("state") or ""),
            position=mq.get("position"),
            group_head=str(mq.get("groupHead") or ""),
            removed_at=str(removed.get("at") or ""),
            removal_reason=str(removed.get("reason") or ""),
            removed_commit=str(removed.get("commit") or ""),
            closes=tuple(
                int(n)
                for n in (data.get("closes") or ())
                if isinstance(n, int) and not isinstance(n, bool)
            ),
            foreign_closes=tuple(str(ref) for ref in (data.get("foreignCloses") or ())),
            # Fail closed against an older gateway whose pr-status omits repository/truncation
            # metadata (#4682).
            closes_truncated=(
                bool(data.get("closesTruncated"))
                or "foreignCloses" not in data
                or "closesTruncated" not in data
            ),
        )

    def commit_message(self, commit: str) -> str:
        path = f"repos/{self.repository()}/commits/{commit}"
        data = parse_json(self.run(["gh", "api", path]), "gh api commit")
        return str((data.get("commit") or {}).get("message") or "")

    def queue_entries(self, base: str) -> list[QueueEntry]:
        """Read-only GraphQL: the base's merge queue, whoever queued each entry."""
        owner, name = self.repository().split("/", 1)
        query = (
            "query($owner: String!, $name: String!, $branch: String!) { repository(owner: "
            "$owner, name: $name) { mergeQueue(branch: $branch) { entries(first: 100) { "
            "pageInfo { hasNextPage } nodes { position enqueuedAt pullRequest { number "
            "headRefOid } } } } } }"
        )
        data = parse_json(
            self.run(
                [
                    "gh",
                    "api",
                    "graphql",
                    "-f",
                    f"query={query}",
                    "-f",
                    f"owner={owner}",
                    "-f",
                    f"name={name}",
                    "-f",
                    f"branch={base}",
                ]
            ),
            "gh api graphql mergeQueue",
        )
        queue = (((data.get("data") or {}).get("repository") or {}).get("mergeQueue")) or {}
        found = queue.get("entries") or {}
        if (found.get("pageInfo") or {}).get("hasNextPage"):
            raise WorldError(f"The merge queue on {base} holds more than 100 entries")
        nodes = found.get("nodes") or []
        entries = []
        for node in nodes:
            pull = node.get("pullRequest") or {}
            if not isinstance(pull.get("number"), int):
                continue
            entries.append(
                QueueEntry(
                    pr=pull["number"],
                    position=node.get("position"),
                    enqueued_at=str(node.get("enqueuedAt") or ""),
                    head=str(pull.get("headRefOid") or ""),
                )
            )
        return sorted(entries, key=lambda e: (e.position is None, e.position or 0))

    def pr_change(self, pr: int) -> PrChange:
        repository = self.repository()
        files = (
            parse_json(
                self.run(["gh", "pr", "view", str(pr), "-R", repository, "--json", "files"]),
                "gh pr view files",
            ).get("files")
            or []
        )
        diff = self.run(["gh", "pr", "diff", str(pr), "-R", repository])
        return PrChange(tuple(str(f.get("path") or "") for f in files if f.get("path")), diff)

    def failed_runs(self, commit: str) -> list[dict[str, Any]]:
        repository = self.repository()
        runs = self._pages(f"repos/{repository}/actions/runs?head_sha={commit}", "workflow_runs")
        failed = []
        for run in runs:
            if run.get("conclusion") not in ("failure", "timed_out"):
                continue
            jobs = self._pages(f"repos/{repository}/actions/runs/{run['id']}/jobs", "jobs")
            failed.append(
                {
                    "id": run.get("id"),
                    "name": run.get("name", ""),
                    "url": run.get("html_url", ""),
                    "event": run.get("event"),
                    "head": run.get("head_sha"),
                    "conclusion": run.get("conclusion"),
                    "jobs": [
                        {
                            "id": job.get("id"),
                            "name": job.get("name", ""),
                            "conclusion": job.get("conclusion"),
                            "steps": [
                                step.get("name", "")
                                for step in job.get("steps") or []
                                if step.get("conclusion") in ("failure", "timed_out")
                            ],
                        }
                        for job in jobs
                        if job.get("conclusion") in ("failure", "timed_out")
                    ],
                }
            )
        return failed

    def job_log(self, job: int) -> str:
        return self.run(["gh", "api", f"repos/{self.repository()}/actions/jobs/{int(job)}/logs"])

    def issue_writer(self, branch: str) -> dict[str, Any]:
        data = self._gateway.call("writer-issue", {"repo": self.repository(), "branch": branch})
        return {key: data.get(key) for key in ("id", "token", "expiresAt", "replaced")}

    def use_session_writer(self, worktree: str, branch: str) -> None:
        if self._gateway.route() != "session":
            return
        from pathlib import Path

        from botcore_factory import session_writer

        base, repo, root = self._gateway, self.repository(), Path(worktree)
        held: dict[str, Any] = {}

        def writer(renew: bool) -> GatewayBridge | None:
            if renew or "bridge" not in held:
                stale = held.get("token") if renew else None
                token = session_writer.writer_token(base, root, repo, branch, stale=stale)
                held["token"] = token
                held["bridge"] = None if token is None else GatewayBridge(_session_client(token))
            return cast("GatewayBridge | None", held["bridge"])

        base.use_writer(writer)

    def revoke_writers(self, branch: str) -> list[str]:
        """A gateway older than ``writer-*`` (COMMAND_NOT_FOUND) has issued none to revoke."""
        try:
            listed = self._gateway.call(
                "writer-list", {"repo": self.repository(), "branch": branch}
            )
        except GatewayError as exc:
            if exc.code == "COMMAND_NOT_FOUND":
                return []
            raise
        revoked = []
        for row in listed.get("writers") or []:
            if not isinstance(row, dict) or row.get("revokedAt") or row.get("branch") != branch:
                continue
            try:
                done = self._gateway.call("writer-revoke", {"writer_id": str(row.get("id"))})
            except GatewayError as exc:
                if exc.code == "NOT_YOURS":  # Another issuer's (a session's): the lane revokes it.
                    continue
                raise
            if done.get("changed"):
                revoked.append(str(row.get("id")))
        return revoked

    def dequeue_pr(self, pr: int, head: str) -> bool:
        """Gateway ``pr-dequeue``, bound to ``head``: it refuses HEAD_MOVED for any other head
        and can never merge or queue. Its ``dequeued`` says whether GitHub took the pull
        request out of the queue; a STILL_QUEUED refusal after a dequeue (GitHub queued it
        again) still counts as one, so the lane does not take out a second PR. A gateway older
        than the lane route's ``pr-dequeue`` (COMMAND_NOT_FOUND) gets ``pr-merge`` with
        ``cancel``, which the lane calls only after reading the PR queued at ``head``."""
        arguments = {"repo": self.repository(), "number": int(pr), "head": head}
        try:
            data = self._gateway.call("pr-dequeue", arguments)
        except GatewayError as exc:
            if exc.code == "COMMAND_NOT_FOUND":
                data = self._gateway.call("pr-merge", {**arguments, "cancel": True})
                return bool(data.get("dequeued"))
            if exc.code == "STILL_QUEUED" and exc.details.get("dequeued") is True:
                return True
            raise
        return bool(data.get("dequeued"))

    def lane_heartbeat(
        self,
        host: str,
        running: bool,
        queued: int,
        last_merge_at: str | None = None,
    ) -> bool:
        return self._heartbeat.report(self.repository(), host, running, queued, last_merge_at)

    def merge_commit(self, pr: int) -> str | None:
        data = parse_json(self.run(["gh", "pr", "view", str(pr), "--json", "mergeCommit"]), "gh pr")
        return (data.get("mergeCommit") or {}).get("oid") or None

    def commit_checks(self, commit: str) -> dict[str, str]:
        """Each check run name's worst state across the workflows (check suites) that ran it,
        the latest run of each within a suite; then each workflow run, as ``workflow: <name>``,
        so a job GitHub has not created yet still holds the answer at ``pending``."""
        repository = self.repository()
        runs = self._pages(f"repos/{repository}/commits/{commit}/check-runs", "check_runs")
        latest: dict[tuple[Any, str], dict[str, Any]] = {}
        for run in runs:
            key = ((run.get("check_suite") or {}).get("id"), run.get("name", ""))
            if (run.get("started_at") or "") >= (latest.get(key, {}).get("started_at") or ""):
                latest[key] = run
        checks: dict[str, str] = {}
        for (_, name), run in latest.items():
            _worst(checks, name, _run_state(run))
        statuses = parse_json(
            self.run(["gh", "api", f"repos/{repository}/commits/{commit}/status"]),
            "gh api status",
        ).get("statuses", [])
        seen = set()
        for status in statuses:  # Newest first: the first of each context is its state.
            name = status.get("context", "")
            if name not in seen:
                seen.add(name)
                state = {"success": "success", "pending": "pending"}.get(status.get("state"))
                _worst(checks, name, state or "failure")
        workflows = self._pages(
            f"repos/{repository}/actions/runs?head_sha={commit}", "workflow_runs"
        )
        for run in workflows:
            _worst(checks, f"workflow: {run.get('name', '')}", _run_state(run))
        return checks

    def _pages(self, path: str, key: str) -> list[dict[str, Any]]:
        """Every item of a paged list; a read that stops short raises."""
        items: list[dict[str, Any]] = []
        separator = "&" if "?" in path else "?"
        for page in range(1, 11):
            found = parse_json(
                self.run(["gh", "api", f"{path}{separator}per_page=100&page={page}"]),
                f"gh api {key}",
            )
            batch = found.get(key, [])
            items += batch
            if len(items) >= found.get("total_count", len(items)) or not batch:
                break
        if len(items) < found.get("total_count", len(items)):
            raise WorldError(f"{path} lists more {key} than were read")
        return items

    def create_issue(self, title: str, body: str, labels: Sequence[str] = ()) -> int:
        data = self._gateway.call(
            "issue-create",
            {
                "repo": self.repository(),
                "title": title,
                "body": body,
                "labels": list(labels),
            },
        )
        return int(data["number"])

    def close_issue(
        self,
        number: int,
        *,
        commit: str,
        change: str,
        branch: str,
        machine: str,
        reason: str = "",
    ) -> None:
        self._gateway.call(
            "issue-close",
            {
                "repo": self.repository(),
                "number": int(number),
                "commit": commit,
                "change": change,
                "holder": {"branch": branch, "machine": machine},
                "reason": reason,
            },
        )

    def revert_pr(self, pr: int, note: str, base: str = "main") -> int:
        data = self._gateway.call(
            "pr-revert",
            {"repo": self.repository(), "numbers": [int(pr)], "reason": note},
        )
        reverts = data.get("revertPrs") or []
        if not reverts:
            raise WorldError(f"Gateway pr-revert returned no revert PR for #{pr}")
        return int(reverts[0]["number"])


#: A state's weight: the worst of several runs of one name is what that name is.
_WEIGHT = {"success": 0, "skipped": 1, "cancelled": 2, "pending": 3, "failure": 4}


def _worst(checks: dict[str, str], name: str, state: str) -> None:
    if _WEIGHT[state] >= _WEIGHT.get(checks.get(name, "success"), 0):
        checks[name] = state


def _run_state(run: dict[str, Any]) -> str:
    """A check run's or workflow run's state."""
    if run.get("status") != "completed":
        return "pending"
    conclusion = run.get("conclusion")
    if conclusion in ("success", "neutral"):
        return "success"
    if conclusion == "skipped":
        return "skipped"
    return "cancelled" if conclusion in ("cancelled", "stale") else "failure"


def _session_client(token: str) -> Any:
    """A gateway client on the session route that presents ``token`` (a session's writer)."""
    from botcore.host_client import resolve_remote_client

    from botcore_factory.real_gateway import SETUP_DOC

    resolved = resolve_remote_client(
        "factory-gateway",
        "FACTORY_GATEWAY",
        "GATEWAY_UNAVAILABLE",
        SETUP_DOC,
        url=None,
        route="session",
        token=token,
    )
    if isinstance(resolved, dict):
        err = resolved.get("error") if isinstance(resolved.get("error"), dict) else {}
        raise GatewayUnavailable(str((err or {}).get("message") or "No gateway for the writer"))
    return resolved


def _split_closing_refs(refs: Any, repository: str) -> tuple[tuple[int, ...], tuple[str, ...]]:
    """A PR's closing references, split into this ``repository``'s issue numbers and the others
    as ``owner/name#number`` (#4673). A reference that does not name its repository counts as
    another repository's: read as local, it would be judged, and closed, as an issue it is not.
    """
    local: list[int] = []
    foreign: list[str] = []
    for ref in refs or []:
        if not isinstance(ref, dict):
            continue
        number = ref.get("number")
        repo = ref.get("repository")
        repo = repo if isinstance(repo, dict) else {}
        owner_row = repo.get("owner")
        owner = owner_row.get("login") if isinstance(owner_row, dict) else None
        name = repo.get("name")
        where = f"{owner}/{name}" if owner and name else "<unknown>"
        if where.lower() == repository and type(number) is int:
            local.append(number)
        else:
            foreign.append(f"{where}#{number}")
    return tuple(local), tuple(foreign)
