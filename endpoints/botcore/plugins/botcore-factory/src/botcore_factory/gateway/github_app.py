"""The gateway's port to the real GitHub, as the factory's GitHub App.

``GitHubApp`` answers every ``GitHub`` method in the shapes ``FakeGitHub`` returns, so the
commands cannot tell them apart. It signs a JWT with the App's private key, exchanges it for an
installation token (an hour; refreshed five minutes early) and never hands that token to a
caller or puts it on a command line: git reads it from its environment.

- Reads that would cost a call per item (issues with their comments, pull requests with the
  issues they close) are one GraphQL query per page; the rest is REST.
- Pushes go from the gateway's bare mirror of the repository, where the caller's bundle put
  the objects, with ``git push --force-with-lease`` against the head the command read, so a
  ref that moved in between is refused by GitHub rather than overwritten (``HeadMoved``).
- A connection failure, a timeout, a 5xx or a secondary rate limit is ``GitHubUnavailable``
  (the call may be repeated); any other refusal is ``GitHubRefused`` with GitHub's message.

Lists are bounded: open issues and pull requests in full, plus the most recently updated
closed ones (``RECENT_CLOSED``), and the repository-wide feeds' latest ``FEED_SIZE`` items.
"""

from __future__ import annotations

import base64
import copy
import re
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import jwt

from botcore_factory.gateway import issue_refs, uploads
from botcore_factory.gateway.etag_cache import ETAG_CACHE_MAX, ConditionalCache
from botcore_factory.gateway.github import (
    FEED_SIZE,
    AlreadyMergeable,
    GitHubRefused,
    GitHubUnavailable,
    HeadMoved,
    MergeMethodNotAllowed,
    UnusableFile,
)
from botcore_factory.gateway.pull_artifacts import PullArtifactReads
from botcore_factory.gateway.secrets import STATELESS_GITHUB_TOKEN
from botcore_factory.labels import ACCEPTED
from botcore_factory.private_files import (
    read_private_file_mtime as read_private_file_mtime,
)
from botcore_factory.private_files import (
    read_private_key as read_private_key,
)
from botcore_factory.private_files import (
    read_private_key_with_mtime as read_private_key_with_mtime,
)
from botcore_factory.squash import squash_body

API = "https://api.github.com"
STATUS_API = "https://www.githubstatus.com/api/v2/incidents/unresolved.json"
#: Closed issues and pull requests read beside the open ones, most recently updated first.
RECENT_CLOSED = 100
#: How many more pages of 100 intake events the one-issue read reads back for an
#: acceptance (#4343); behind them it reads as undated, which holds the issue.
INTAKE_PAGES = 10
#: Seconds before an installation token's expiry at which a new one is made.
TOKEN_MARGIN = 300
#: Seconds the first fetch of a repository's main into an empty mirror may take.
FIRST_FETCH_SECONDS = 1800.0
_METHODS = {"merge": "MERGE", "squash": "SQUASH", "rebase": "REBASE"}
_REVERT_BRANCH = re.compile(r"^revert-(\d+)-")


class GitHubApp(PullArtifactReads):
    """The GitHub port as one App installation."""

    def __init__(  # noqa: PLR0913 - keyword-only App config and test doubles
        self,
        *,
        app_id: int,
        installation_id: int,
        private_key: str,
        bot: str,
        data_dir: Path,
        transport: httpx.BaseTransport | None = None,
        clock: Any = time.time,
        git_url: str = "https://github.com",
        key_mtime: float | None = None,
        read_only_token_mtime: float | None = None,
        read_only_token_path: Path | None = None,
        owner: str | None = None,
    ) -> None:
        self.app_id = app_id
        self.installation_id = installation_id
        self.bot = bot
        #: The owner's login: with the App's own, the only actor whose intake:accepted counts.
        self.owner = owner
        self.data_dir = data_dir
        self._key = private_key
        self._key_mtime = key_mtime
        self._read_only_token_mtime = read_only_token_mtime
        self._read_only_token_path = read_only_token_path
        self._clock = clock
        self._git_url = git_url.rstrip("/")
        self._http = httpx.Client(
            base_url=API,
            transport=transport,
            timeout=httpx.Timeout(30.0, connect=10.0),
            headers={
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "factory-gateway",
            },
            follow_redirects=False,
        )
        self._token: tuple[str, float] | None = None
        self._token_lock = threading.Lock()
        self._etag = ConditionalCache(ETAG_CACHE_MAX)
        #: Ids from this process's filings' replies: the attach after one saves a GET (#5373).
        self._issue_ids: dict[tuple[str, int], int] = {}

    # ── credentials ───────────────────────────────────────────────────────

    def _jwt(self) -> str:
        now = int(self._clock())
        claims = {"iat": now - 60, "exp": now + 540, "iss": str(self.app_id)}
        return jwt.encode(claims, self._key, algorithm="RS256")

    def token(self) -> str:
        """A current installation token, made when the last is within its margin of expiry."""
        with self._token_lock:
            if self._token is None or self._token[1] - TOKEN_MARGIN <= self._clock():
                response = self._send(
                    "POST",
                    f"/app/installations/{self.installation_id}/access_tokens",
                    auth=f"Bearer {self._jwt()}",
                )
                if response.status_code != 201:
                    # A bad key or clock (401), or the App uninstalled (404): the operator's.
                    raise GitHubRefused(
                        response.status_code,
                        f"the installation token was refused: {_message(response)}",
                    )
                try:
                    body = response.json()
                    self._token = (body["token"], _epoch(body["expires_at"]))
                except (ValueError, KeyError, TypeError):
                    raise GitHubUnavailable("the installation token answer was malformed") from None
            return self._token[0]

    def token_age(self) -> float | None:
        """Seconds the current token has left, for gateway-status; None before the first."""
        with self._token_lock:
            token = self._token
        return None if token is None else token[1] - self._clock()

    def key_age(self) -> float | None:
        """Seconds since the App's private key file was modified; None when not read from disk."""
        return None if self._key_mtime is None else max(0.0, self._clock() - self._key_mtime)

    def read_only_token_age(self) -> float | None:
        """Seconds since the cells' read-only token file was modified; None when unconfigured.

        When constructed with ``read_only_token_path``, re-validates the file on one open
        descriptor on each check so rotating the token updates the reported age without a restart.
        """
        mtime = self._read_only_token_mtime
        if self._read_only_token_path is not None:
            try:
                mtime = read_private_file_mtime(self._read_only_token_path)
            except (OSError, ValueError):
                return None
        if mtime is None:
            return None
        return float(max(0.0, self._clock() - mtime))

    def ages(self) -> dict[str, int | None]:
        """Credential ages in seconds for gateway-status: key age, token seconds left, and
        optionally the cells' read-only token age when configured."""
        key = self.key_age()
        token = self.token_age()
        result: dict[str, int | None] = {
            "appKey": None if key is None else int(key),
            "token": None if token is None else max(0, int(token)),
        }
        read_only = self.read_only_token_age()
        if read_only is not None:
            result["readOnlyToken"] = int(read_only)
        return result

    # ── transport ─────────────────────────────────────────────────────────

    def _send(
        self,
        method: str,
        url: str,
        *,
        auth: str | None = None,
        headers: dict[str, str] | None = None,
        **kwargs: Any,
    ) -> httpx.Response:
        try:
            merged = dict(headers or {})
            merged["Authorization"] = auth or f"Bearer {self.token()}"
        except GitHubUnavailable as exc:
            raise GitHubUnavailable(str(exc), sent=False) from None  # Nothing was sent yet.
        try:
            response = self._http.request(method, url, headers=merged, **kwargs)
        except httpx.HTTPError as exc:
            # A connection that never opened sent nothing; any later failure may follow a write.
            sent = not isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout))
            raise GitHubUnavailable(
                f"{method} {_path(url)}: {type(exc).__name__}", sent=sent
            ) from None
        if _rate_limited(response):
            raise GitHubUnavailable(
                f"{method} {_path(url)} answered {response.status_code}", sent=False
            )
        if response.status_code >= 500:
            raise GitHubUnavailable(f"{method} {_path(url)} answered {response.status_code}")
        return response

    def _call(
        self,
        method: str,
        url: str,
        *,
        ok: tuple[int, ...] = (200, 201, 204),
        none: tuple[int, ...] = (),
        **kwargs: Any,
    ) -> Any:
        """The decoded body; None for a status in ``none``; GitHubRefused for any other."""
        response = self._send(method, url, **kwargs)
        if response.status_code in none:
            return None
        if response.status_code not in ok:
            raise GitHubRefused(response.status_code, _message(response))
        return response.json() if response.content else None

    def _call_conditional(
        self,
        url: str,
        params: dict[str, Any] | None = None,
        *,
        none: tuple[int, ...] = (),
    ) -> Any:
        """Conditional REST GET using ``ETag`` / ``If-None-Match``, returning a cached deep copy on
        HTTP 304 Not Modified without spending GitHub REST rate-limit quota (#3471)."""
        key = self._etag.key(url, params)
        cached = self._etag.get(key)
        extra = {"If-None-Match": cached[0]} if cached is not None else None
        response = self._send("GET", url, params=params, headers=extra)
        if response.status_code == 304:
            if cached is None:
                raise GitHubUnavailable(
                    f"GET {_path(url)} answered 304 without a cached ETag", sent=False
                )
            return copy.deepcopy(cached[1])
        if response.status_code in none:
            self._etag.drop(key)
            return None
        if response.status_code != 200:
            raise GitHubRefused(response.status_code, _message(response))
        body = response.json() if response.content else None
        etag = response.headers.get("ETag")
        if etag:
            self._etag.put(key, etag, body, None)
        else:
            self._etag.drop(key)
        return body

    def _pages(
        self,
        url: str,
        params: dict[str, Any] | None = None,
        limit: int | None = None,
        *,
        items_key: str = "check_runs",
        none: tuple[int, ...] = (),
        denied_hint: str | None = None,
        conditional: bool = False,
    ) -> list[dict[str, Any]]:
        """Every item a paginated REST list returns, following its Link header.

        When ``conditional=True``, sends ``If-None-Match`` with the cached ``ETag`` per page and
        reuses the cached page body and next link on HTTP 304 Not Modified (#3471).
        """
        items: list[dict[str, Any]] = []
        next_url: str | None = url
        query: dict[str, Any] | None = {"per_page": 100, **(params or {})}
        while next_url and (limit is None or len(items) < limit):
            key = self._etag.key(next_url, query) if conditional else None
            cached = self._etag.get(key) if key is not None else None
            extra = {"If-None-Match": cached[0]} if cached is not None else None
            response = self._send("GET", next_url, params=query, headers=extra)
            if conditional and response.status_code == 304:
                if cached is None:
                    raise GitHubUnavailable(
                        f"GET {_path(next_url)} answered 304 without a cached ETag", sent=False
                    )
                body = copy.deepcopy(cached[1])
                page_next = cached[2]
            else:
                if response.status_code in none:
                    if key is not None:
                        self._etag.drop(key)
                    return items
                if response.status_code != 200:
                    message = _message(response)
                    if denied_hint and response.status_code in (401, 403):
                        message = f"{denied_hint}: {message}"
                    raise GitHubRefused(response.status_code, message)
                body = response.json()
                page_next = response.links.get("next", {}).get("url")
                if page_next and not page_next.startswith(f"{API}/"):
                    raise GitHubRefused(0, "a page link left the GitHub API")
                if key is not None:
                    etag = response.headers.get("ETag")
                    if etag:
                        self._etag.put(key, etag, body, page_next)
                    else:
                        self._etag.drop(key)
            items += body if isinstance(body, list) else body.get(items_key, [])
            next_url = page_next
            query = None  # The next link carries the query.
        return items if limit is None else items[:limit]

    def _graphql(self, query: str, **variables: Any) -> dict[str, Any]:
        body = self._call("POST", "/graphql", json={"query": query, "variables": variables})
        errors = body.get("errors") or []
        if errors:
            kinds = {e.get("type") for e in errors}
            if "RATE_LIMITED" in kinds:
                raise GitHubUnavailable("GraphQL answered RATE_LIMITED", sent=False)
            if body.get("data") is None or kinds != {"NOT_FOUND"}:
                raise GitHubRefused(200, "; ".join(e.get("message", "") for e in errors))
        return dict(body.get("data") or {})

    def _graph_pages(
        self, query: str, path: tuple[str, ...], limit: int | None, **variables: Any
    ) -> list[dict[str, Any]]:
        nodes: list[dict[str, Any]] = []
        cursor: str | None = None
        while limit is None or len(nodes) < limit:
            data = self._graphql(query, cursor=cursor, **variables)
            connection: Any = data
            for key in path:
                connection = (connection or {}).get(key)
            if connection is None:
                raise GitHubRefused(404, f"GitHub has no {'.'.join(path)} here")
            nodes += connection["nodes"]
            page = connection["pageInfo"]
            if not page["hasNextPage"]:
                break
            cursor = page["endCursor"]
        return nodes if limit is None else nodes[:limit]

    # ── reads ─────────────────────────────────────────────────────────────

    def now(self) -> str | None:
        return None  # The gateway's own clock.

    def issue(self, repo: str, number: int) -> dict[str, Any] | None:
        data = self._graphql(_ISSUE_QUERY, **_owner_name(repo), number=number)
        if data.get("repository") is None:
            # Not "no such issue": the App could not see the repository (a lost installation,
            # an outage), which may pass. Only a resolved repository answers that an issue is
            # missing for good (lushly-dev/afd#4166).
            raise GitHubRefused(404, f"GitHub did not resolve the repository {repo}")
        node = data["repository"].get("issue")
        if node is None:
            return None
        issue = self._issue_shape(repo, node)
        issue["type"] = (node.get("issueType") or {}).get("name")
        issue["parent"] = _parent(node.get("parent"), repo)
        issue["subIssues"] = int((node.get("subIssuesSummary") or {}).get("total") or 0)
        self._older_intake_events(repo, number, node)
        issue["acceptedAt"], issue["editedAt"] = _intake_times(node, self.owner, self.bot)
        issue.update(issue_refs.closing(node, repo))
        issue.update(issue_refs.deletions(node, _login))
        return issue

    def _older_intake_events(self, repo: str, number: int, node: dict[str, Any]) -> None:
        """Page back through ``node``'s intake events until they hold the latest
        ``intake:accepted`` add and every event in its second (#4343): the first read gives
        only the last 100, behind which an acceptance would read as undated. Only an issue
        that carries the label now is paged. When older events could still change the answer
        and are not read (past ``INTAKE_PAGES`` more pages, or a page GitHub did not give),
        the adds are dropped: the acceptance reads as undated and the issue stays held. So are
        they when any page holds an event GitHub gave as null, which may be a later add, or an
        edit, that cannot be judged."""
        connection = node.get("intakeEvents") or {}
        events, unread = _intake_nodes(connection)
        page = connection.get("pageInfo") or {}
        labels = {
            (label or {}).get("name") for label in (node.get("labels") or {}).get("nodes") or []
        }
        if ACCEPTED not in labels:
            return
        for _ in range(INTAKE_PAGES):
            if unread or not page.get("hasPreviousPage") or not _older_needed(events):
                break
            data = self._graphql(
                _INTAKE_PAGE_QUERY, **_owner_name(repo), number=number, before=page["startCursor"]
            )
            older = ((data.get("repository") or {}).get("issue") or {}).get("intakeEvents")
            if not isinstance(older, dict):
                unread = True
                break
            nodes, unread = _intake_nodes(older)
            events = nodes + events
            page = older.get("pageInfo") or {}
        if unread or (page.get("hasPreviousPage") is not False and _older_needed(events)):
            events = [e for e in events if not _accepted_add(e)]
        node["intakeEvents"] = {"nodes": events}

    def issues(self, repo: str) -> list[dict[str, Any]]:
        found = {}
        for states, limit in ((["OPEN"], None), (["CLOSED"], RECENT_CLOSED)):
            nodes = self._graph_pages(
                _ISSUES_QUERY, ("repository", "issues"), limit, **_owner_name(repo), states=states
            )
            for node in nodes:
                found[node["number"]] = self._issue_shape(repo, node)
        return [found[number] for number in sorted(found)]

    def _issue_shape(self, repo: str, node: dict[str, Any]) -> dict[str, Any]:
        comments = node["comments"]
        rows = [_comment_shape(c) for c in comments["nodes"]]
        if comments["pageInfo"]["hasPreviousPage"]:
            rows = self.comments(repo, node["number"])  # Claims may sit in any comment.
        closed_nodes = (node.get("timelineItems") or {}).get("nodes") or []
        last_closed_at = next(
            (
                item["createdAt"]
                for item in reversed(closed_nodes)
                if item and item.get("createdAt")
            ),
            node.get("closedAt"),
        )
        return {
            "number": node["number"],
            "state": node["state"].lower(),
            "title": node["title"],
            "body": node["body"],
            "labels": [label["name"] for label in node["labels"]["nodes"]],
            "assignees": [a["login"] for a in node["assignees"]["nodes"]],
            **({"createdAt": node["createdAt"]} if node.get("createdAt") else {}),
            **({"lastClosedAt": last_closed_at} if last_closed_at else {}),
            "author": _issue_author(node),
            "comments": rows,
        }

    def pull(self, repo: str, number: int) -> dict[str, Any] | None:
        data = self._graphql(_PULL_QUERY, **_owner_name(repo), number=number)
        node = (data.get("repository") or {}).get("pullRequest")
        return None if node is None else _pull_shape(node, self.bot, repo)

    def pulls(self, repo: str) -> list[dict[str, Any]]:
        found = {}
        for states, limit in ((["OPEN"], None), (["CLOSED", "MERGED"], RECENT_CLOSED)):
            nodes = self._graph_pages(
                _PULLS_QUERY,
                ("repository", "pullRequests"),
                limit,
                **_owner_name(repo),
                states=states,
            )
            for node in nodes:
                found[node["number"]] = _pull_shape(node, self.bot, repo)
        return [found[number] for number in sorted(found)]

    def branch_pulls(self, repo: str, branch: str) -> list[dict[str, Any]]:
        nodes = self._graph_pages(
            _BRANCH_PULLS_QUERY,
            ("repository", "pullRequests"),
            None,
            **_owner_name(repo),
            branch=branch,
        )
        shaped = (_pull_shape(node, self.bot, repo) for node in nodes)
        return [pull for pull in shaped if pull["branch"] == branch]  # Not a fork's.

    def repo_labels(self, repo: str) -> list[str]:
        return [label["name"] for label in self._pages(f"/repos/{repo}/labels")]

    def file(self, repo: str, path: str) -> str | None:
        # No ref: GitHub reads the default branch, so no branch's copy of a policy file counts.
        body = self._call("GET", f"/repos/{repo}/contents/{quote(path)}", none=(404,))
        if body is None:
            return None
        if not isinstance(body, dict) or body.get("type") != "file":
            raise UnusableFile(f"{path} is not a file")
        if body.get("encoding") != "base64" or not isinstance(body.get("content"), str):
            # GitHub gives no content for a file over 1 MB: read it as unusable, not as absent.
            raise UnusableFile(f"GitHub gave no content for {path}, as for a file over 1 MB")
        try:
            return base64.b64decode(body["content"]).decode("utf-8")
        except ValueError as exc:  # UnicodeDecodeError and binascii.Error are ValueErrors.
            raise UnusableFile(f"{path} is not UTF-8 text: {exc}") from None

    def comments(self, repo: str, number: int) -> list[dict[str, Any]]:
        rows = self._pages(f"/repos/{repo}/issues/{number}/comments")
        return [_rest_comment(row) for row in rows]

    def ref(self, repo: str, ref: str) -> str | None:
        body = self._call("GET", f"/repos/{repo}/git/ref/{_short(ref)}", none=(404,))
        if not isinstance(body, dict) or not isinstance(body.get("object"), dict):
            return None  # A list is GitHub's prefix match: no ref by that exact name.
        sha = body["object"].get("sha")
        return str(sha) if sha is not None else None

    def has_commit(self, repo: str, sha: str) -> bool:
        if not re.fullmatch(r"[0-9a-f]{40}", sha or ""):
            return False
        return self._call("GET", f"/repos/{repo}/commits/{sha}", none=(404, 422)) is not None

    def on_main(self, repo: str, sha: str) -> bool:
        if not re.fullmatch(r"[0-9a-f]{40}", sha or ""):
            return False
        body = self._call(
            "GET",
            f"/repos/{repo}/compare/main...{sha}",
            params={"per_page": 1},
            none=(404,),
        )
        return body is not None and body.get("status") in {"identical", "behind"}

    def pull_rest(self, repo: str, number: int) -> dict[str, Any] | None:
        """Conditional REST poll of one pull request (``ETag`` / ``304 Not Modified``) for G3."""
        row = self._call_conditional(f"/repos/{repo}/pulls/{number}", none=(404,))
        if not isinstance(row, dict):
            return None
        raw_head = row.get("head")
        head_obj: dict[str, Any] = raw_head if isinstance(raw_head, dict) else {}
        return {
            "number": int(row["number"]),
            "state": "merged" if row.get("merged_at") else str(row.get("state") or "").lower(),
            "merged": bool(row.get("merged") or row.get("merged_at")),
            "mergedAt": row.get("merged_at"),
            "head": str(head_obj.get("sha") or ""),
            "branch": str(head_obj.get("ref") or ""),
            "draft": bool(row.get("draft")),
        }

    def check_runs(self, repo: str, head: str) -> list[dict[str, Any]]:
        rows = self._pages(f"/repos/{repo}/commits/{head}/check-runs", conditional=True)
        runs = [_check_shape(row) for row in rows]
        return sorted(
            runs,
            key=lambda run: (
                run.get("status") != "completed" and not run.get("queuedAt"),
                run.get("queuedAt") or "",
                run["id"],
            ),
        )

    def commit_statuses(self, repo: str, head: str) -> list[dict[str, Any]]:
        rows = self._pages(
            f"/repos/{repo}/commits/{head}/status",
            items_key="statuses",
            none=(404,),
            denied_hint=(
                "commit statuses read denied (grant 'Commit statuses: read' to the GitHub App)"
            ),
            conditional=True,
        )
        return [
            {"context": str(row.get("context") or ""), "state": str(row.get("state") or "")}
            for row in rows
            if isinstance(row, dict)
        ]

    def variable(self, repo: str, name: str) -> str | None:
        body = self._call(
            "GET", f"/repos/{repo}/actions/variables/{quote(name, safe='')}", none=(404,)
        )
        return None if body is None else str(body["value"])

    def workflow_runs(self, repo: str, head: str) -> list[dict[str, Any]]:
        rows = self._pages(
            f"/repos/{repo}/actions/runs",
            {"head_sha": head, "event": "pull_request"},
            items_key="workflow_runs",
            denied_hint="grant Actions: Read on the gateway App",
            conditional=True,
        )
        return [
            {
                "id": int(row["id"]),
                "workflowId": row.get("workflow_id"),
                "path": row.get("path"),
                "headSha": str(row.get("head_sha") or head),
                "event": str(row.get("event") or "pull_request"),
                "status": str(row.get("status") or ""),
                "conclusion": row.get("conclusion"),
                "runAttempt": int(row.get("run_attempt") or 1),
                "pullRequests": [
                    int(pr["number"])
                    for pr in (row.get("pull_requests") or [])
                    if isinstance(pr, dict)
                    and isinstance(pr.get("number"), int)
                    and not isinstance(pr.get("number"), bool)
                ],
                **({"updatedAt": str(row["updated_at"])} if row.get("updated_at") else {}),
                **(
                    {"runStartedAt": str(row["run_started_at"])}
                    if row.get("run_started_at")
                    else {}
                ),
                **(
                    {"checkSuiteId": int(row["check_suite_id"])}
                    if isinstance(row.get("check_suite_id"), int)
                    and not isinstance(row.get("check_suite_id"), bool)
                    else {}
                ),
            }
            for row in rows
            if isinstance(row.get("id"), int) and not isinstance(row.get("id"), bool)
        ]

    def issue_events(self, repo: str) -> list[dict[str, Any]]:
        rows = self._pages(f"/repos/{repo}/issues/events", limit=FEED_SIZE, conditional=True)
        return [
            {
                "id": row["id"],
                "at": row["created_at"],
                "kind": row["event"],
                "target": _target(row.get("issue") or {}),
                "by": _login(row.get("actor")),
                "label": (row.get("label") or {}).get("name"),
            }
            for row in rows
        ]

    def comment_feed(self, repo: str) -> list[dict[str, Any]]:
        rows = self._pages(
            f"/repos/{repo}/issues/comments",
            {"sort": "updated", "direction": "desc"},
            limit=FEED_SIZE,
            conditional=True,
        )
        return [
            {
                # The feed is sorted and cut by ``updated``, not by ``at`` (lushly-dev/afd#3964).
                **_rest_comment(row),
                "target": _comment_target(row),
                "by": _login(row.get("user")),
                "association": row.get("author_association"),
            }
            for row in rows
        ]

    def actions_status(self) -> dict[str, Any] | None:
        """GitHub's own unresolved incident touching Actions, or None (also when unknown)."""
        try:
            response = httpx.get(STATUS_API, timeout=10.0, follow_redirects=False)
            incidents = response.json().get("incidents", []) if response.status_code == 200 else []
        except (httpx.HTTPError, ValueError):
            return None
        for incident in incidents:
            names = [c.get("name", "") for c in incident.get("components", [])]
            if any("Actions" in name for name in names) or "Actions" in incident.get("name", ""):
                return {"incident": incident.get("name"), "since": incident.get("created_at")}
        return None

    def rate_limit(self) -> dict[str, Any]:
        body = self._call("GET", "/rate_limit")
        resources = body.get("resources") if isinstance(body, dict) else None
        result = _budget(resources.get("core")) if isinstance(resources, dict) else None
        if result is None or not isinstance(resources, dict):
            raise GitHubUnavailable("the rate-limit answer was malformed")
        graphql = _budget(resources.get("graphql"))
        if graphql is not None:
            result["graphql"] = graphql
        return result

    # ── writes, all as the App's bot ──────────────────────────────────────

    def set_labels(self, repo: str, number: int, labels: list[str]) -> None:
        self._call("PUT", f"/repos/{repo}/issues/{number}/labels", json={"labels": list(labels)})

    def add_labels(self, repo: str, number: int, labels: list[str]) -> None:
        self._call("POST", f"/repos/{repo}/issues/{number}/labels", json={"labels": list(labels)})

    def remove_label(self, repo: str, number: int, label: str) -> None:
        # 404: the label is not on the issue (or not defined), which is the state asked for.
        self._call(
            "DELETE",
            f"/repos/{repo}/issues/{number}/labels/{quote(label, safe='')}",
            none=(404,),
        )

    def set_assignees(self, repo: str, number: int, assignees: list[str]) -> None:
        self._call("PATCH", f"/repos/{repo}/issues/{number}", json={"assignees": list(assignees)})

    def add_assignees(self, repo: str, number: int, assignees: list[str]) -> list[str]:
        row = self._call(
            "POST",
            f"/repos/{repo}/issues/{number}/assignees",
            json={"assignees": list(assignees)},
        )
        if isinstance(row, dict) and isinstance(row.get("assignees"), list):
            return [
                str(a["login"]) for a in row["assignees"] if isinstance(a, dict) and a.get("login")
            ]
        return list(assignees)

    def add_comment(self, repo: str, number: int, body: str) -> dict[str, Any]:
        row = self._call("POST", f"/repos/{repo}/issues/{number}/comments", json={"body": body})
        return _rest_comment(row)

    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]:
        path = f"/repos/{repo}/issues/comments/{comment_id}"
        return _rest_comment(self._call("PATCH", path, json={"body": body}))

    def delete_comment(self, repo: str, comment_id: int) -> None:
        self._call("DELETE", f"/repos/{repo}/issues/comments/{comment_id}", none=(404,))

    def create_issue(
        self, repo: str, title: str, body: str, labels: list[str], type: str | None = None
    ) -> int:
        fields: dict[str, Any] = {"title": title, "body": body, "labels": labels}
        if type is not None:
            fields["type"] = type  # REST takes the type's name.
        row = self._call("POST", f"/repos/{repo}/issues", json=fields)
        number = int(row["number"])
        if len(self._issue_ids) >= 1024:  # Kept small: only the attach after a filing reads it.
            self._issue_ids.clear()
        if isinstance(row.get("id"), int):
            self._issue_ids[(repo, number)] = row["id"]
        return number

    def issue_types(self, repo: str) -> list[str]:
        data = self._graphql(_ISSUE_TYPES, **_owner_name(repo))
        types = ((data.get("repository") or {}).get("issueTypes") or {}).get("nodes") or []
        # A type the organization disabled is refused by GitHub, so it is not offered.
        return [row["name"] for row in types if row and row.get("isEnabled", True)]

    def set_issue_type(self, repo: str, number: int, type: str | None) -> None:
        self._call("PATCH", f"/repos/{repo}/issues/{number}", json={"type": type})

    def set_issue_state(self, repo: str, number: int, state: str, reason: str | None) -> None:
        fields = {"state": state, "state_reason": reason if state == "closed" else "reopened"}
        self._call("PATCH", f"/repos/{repo}/issues/{number}", json=fields)

    def _issue_id(self, repo: str, number: int) -> int:
        """The issue's database id, which the sub-issue endpoints take, not its number."""
        known = self._issue_ids.get((repo, number))
        return known or int(self._call("GET", f"/repos/{repo}/issues/{number}")["id"])

    def add_sub_issue(self, repo: str, parent: int, child: int) -> None:
        self._call(
            "POST",
            f"/repos/{repo}/issues/{parent}/sub_issues",
            json={"sub_issue_id": self._issue_id(repo, child), "replace_parent": True},
        )

    def remove_sub_issue(self, repo: str, parent: int, child: int) -> None:
        self._call(
            "DELETE",
            f"/repos/{repo}/issues/{parent}/sub_issue",
            json={"sub_issue_id": self._issue_id(repo, child)},
        )

    def _classify_push_error(self, repo: str, ref: str, exc: uploads.GitError) -> Any:
        text = f"{exc}\n{exc.output}".strip()
        if re.search(
            r"stale info|fetch first|incorrect old value|failed to update ref|cannot lock ref",
            text,
        ):
            raise HeadMoved(self.ref(repo, ref) or "") from None
        if re.search(
            r"Could not resolve|Failed to connect|Connection refused|"
            r"Network is unreachable|No route to host|not a git repository|"
            r"cannot change to|src refspec .* does not match",
            text,
            re.IGNORECASE,
        ):
            raise GitHubUnavailable(f"git push: {_redact(text)}", sent=False) from None
        if re.search(
            r"(?:^|\n)!\s+\[(?:remote )?rejected\]|"
            r"(?:^|\n)!\t[^\n]*\t\[(?:remote )?rejected\]|"
            r"Authentication failed|returned error: 40[134]\b|"
            r"Repository not found|Permission to .* denied",
            text,
            re.IGNORECASE,
        ):
            raise GitHubRefused(0, f"git push: {_redact(text)}") from None
        raise GitHubUnavailable(f"git push: {_redact(text)}", sent=True) from None

    def update_ref(self, repo: str, ref: str, head: str, expected: str | None = None) -> None:
        """Push ``head`` from the mirror to ``ref``, only if GitHub still has ``expected``
        there (None: only if the ref does not exist)."""
        mirror = uploads.mirror_path(self.data_dir, repo)
        try:
            has_head = (mirror / "HEAD").is_file()
        except OSError as exc:
            raise GitHubUnavailable(
                f"git push: local mirror for {repo} is inaccessible: {exc}", sent=False
            ) from None
        if not has_head:
            raise GitHubUnavailable(f"git push: local mirror for {repo} is missing", sent=False)
        lease = f"--force-with-lease={ref}:{expected or ''}"
        try:
            env = self._git_env()
        except GitHubUnavailable as exc:
            # Credential acquisition failed before git ran: nothing was sent to the remote.
            raise GitHubUnavailable(str(exc), sent=False) from None
        try:
            lock = uploads.mirror_lock(mirror)
        except OSError as exc:
            raise GitHubUnavailable(
                f"git push: local mirror for {repo} is inaccessible: {exc}", sent=False
            ) from None
        try:
            with lock:
                uploads.git(
                    mirror,
                    "push",
                    "--porcelain",
                    "--no-verify",
                    lease,
                    f"{self._git_url}/{repo}.git",
                    f"{head}:{ref}",
                    env=env,
                )
        except uploads.GitError as exc:
            self._classify_push_error(repo, ref, exc)

    def delete_ref(self, repo: str, ref: str, expected: str) -> None:
        """Delete ``ref`` on GitHub only if it still points to ``expected``."""
        try:
            mirror = uploads.ensure_mirror(self.data_dir, repo)
            lock = uploads.mirror_lock(mirror)
        except (OSError, uploads.GitError) as exc:
            raise GitHubUnavailable(
                f"git push: local mirror for {repo} is inaccessible: {exc}", sent=False
            ) from None
        try:
            env = self._git_env()
        except GitHubUnavailable as exc:
            raise GitHubUnavailable(str(exc), sent=False) from None
        lease = f"--force-with-lease={ref}:{expected}"
        try:
            with lock:
                uploads.git(
                    mirror,
                    "push",
                    "--porcelain",
                    "--no-verify",
                    lease,
                    f"{self._git_url}/{repo}.git",
                    f":{ref}",
                    env=env,
                )
        except uploads.GitError as exc:
            self._classify_push_error(repo, ref, exc)

    def write_ref_files(self, repo: str, ref: str, files: dict[str, str], message: str) -> str:
        """Build an orphan root commit containing ``files`` inside the mirror and push it to
        ``ref``."""
        for name in files:
            if not re.fullmatch(r"[A-Za-z0-9._-]+", name) or name in {".", ".."}:
                raise GitHubRefused(0, f"invalid ref file name: {name!r}")
        try:
            mirror = uploads.ensure_mirror(self.data_dir, repo)
            lock = uploads.mirror_lock(mirror)
        except (OSError, uploads.GitError) as exc:
            raise GitHubUnavailable(
                f"git push: local mirror for {repo} is inaccessible: {exc}", sent=False
            ) from None
        try:
            env = self._git_env()
        except GitHubUnavailable as exc:
            raise GitHubUnavailable(str(exc), sent=False) from None
        with lock:
            try:
                entries: list[str] = []
                for name, content in sorted(files.items()):
                    blob = uploads.git(
                        mirror, "hash-object", "-w", "--stdin", stdin_text=content
                    ).strip()
                    entries.append(f"100644 blob {blob}\t{name}\n")
                tree = uploads.git(mirror, "mktree", stdin_text="".join(entries)).strip()
                commit = uploads.git(
                    mirror,
                    "-c",
                    "user.name=botcore-factory",
                    "-c",
                    "user.email=factory@localhost",
                    "commit-tree",
                    tree,
                    "-m",
                    message,
                ).strip()
            except uploads.GitError as exc:
                raise GitHubUnavailable(
                    f"git commit-tree: {_redact(str(exc))}", sent=False
                ) from None
            try:
                uploads.git(
                    mirror,
                    "push",
                    "--porcelain",
                    "--no-verify",
                    "--force",
                    f"{self._git_url}/{repo}.git",
                    f"{commit}:{ref}",
                    env=env,
                )
            except uploads.GitError as exc:
                self._classify_push_error(repo, ref, exc)
        return commit

    def fetch_main(self, repo: str, deadline: float | None = None) -> None:
        """Bring the mirror's ``main`` to GitHub's, so a bundle's new commits are counted
        against the real main. Without ``deadline`` (at startup) a first fetch of the whole
        history gets ``FIRST_FETCH_SECONDS``; within an upload's deadline a mirror that has
        never fetched is refused as not ready rather than primed inside the request."""
        try:
            mirror = uploads.ensure_mirror(self.data_dir, repo)
            with uploads.mirror_lock(mirror):
                primed = bool(uploads.git(mirror, "for-each-ref", uploads.MAIN).strip())
                if not primed and deadline is not None:
                    raise GitHubUnavailable(
                        f"the gateway has not fetched {repo} yet; it does at startup"
                    )
                if not primed:
                    deadline = time.monotonic() + FIRST_FETCH_SECONDS
                uploads.git(
                    mirror,
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    "--no-write-fetch-head",
                    f"{self._git_url}/{repo}.git",
                    f"+{uploads.MAIN}:{uploads.MAIN}",
                    deadline=deadline,
                    env=self._git_env(),
                )
        except uploads.GitError as exc:
            text = _redact(str(exc))
            pattern = r"not found|Authentication failed|returned error: 403|denied"
            if re.search(pattern, text, re.IGNORECASE):
                raise GitHubRefused(0, f"git fetch: {text}") from None
            raise GitHubUnavailable(f"git fetch: {text}") from None

    def _git_env(self) -> dict[str, str]:
        """The token as an extra header, through git's environment config, never argv."""
        basic = base64.b64encode(f"x-access-token:{self.token()}".encode()).decode()
        return {
            "GIT_CONFIG_COUNT": "2",
            "GIT_CONFIG_KEY_0": f"http.{self._git_url}/.extraheader",
            "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}",
            "GIT_CONFIG_KEY_1": "http.followRedirects",
            "GIT_CONFIG_VALUE_1": "false",
        }

    def create_pull(
        self,
        repo: str,
        branch: str,
        title: str,
        body: str,
        *,
        base: str = "main",
        draft: bool = False,
    ) -> int:
        payload: dict[str, Any] = {"head": branch, "base": base, "title": title, "body": body}
        if draft:
            payload["draft"] = True
        row = self._call("POST", f"/repos/{repo}/pulls", json=payload)
        return int(row["number"])

    def update_pull(self, repo: str, number: int, *, title: str, body: str) -> None:
        self._call("PATCH", f"/repos/{repo}/pulls/{number}", json={"title": title, "body": body})

    def mark_ready(self, repo: str, number: int) -> None:
        self._graphql(_MARK_READY, id=self._node_id(repo, number))

    def _squash_body(self, repo: str, number: int, method: str) -> str | None:
        """A squash's body (``squash_body``); None for another method, which adds no trailers."""
        if method != "squash":
            return None
        return squash_body(self._pages(f"/repos/{repo}/pulls/{number}/commits"))

    def merge_pull(self, repo: str, number: int, head: str, method: str) -> str:
        sent = {"sha": head, "merge_method": method}
        body = self._squash_body(repo, number, method)
        if body is not None:
            sent["commit_message"] = body
        response = self._send("PUT", f"/repos/{repo}/pulls/{number}/merge", json=sent)
        if response.status_code == 409:
            current = self.pull(repo, number)
            raise HeadMoved((current or {}).get("head") or "")
        if response.status_code == 405 and "not allowed" in _message(response).lower():
            raise MergeMethodNotAllowed(method)
        if response.status_code != 200:
            raise GitHubRefused(response.status_code, _message(response))
        merged = self.pull(repo, number) or {}
        return str(merged.get("mergedAt") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))

    def enable_auto_merge(self, repo: str, number: int, head: str, method: str) -> None:
        node = self._node_id(repo, number)
        body = self._squash_body(repo, number, method)
        try:
            self._graphql(
                _ENABLE_AUTO_MERGE,
                id=node,
                method=_METHODS.get(method, method.upper()),
                head=head,
                **({} if body is None else {"body": body}),
            )
        except GitHubRefused as refused:
            text = refused.message.lower()
            if "not allowed" in text and "merge" in text:
                raise MergeMethodNotAllowed(method) from None
            if "clean status" in text:
                raise AlreadyMergeable() from None
            # Whatever GitHub's wording, the head moved only if the pull request says so.
            current = (self.pull(repo, number) or {}).get("head")
            if current and current != head:
                raise HeadMoved(current) from None
            raise

    def disable_auto_merge(self, repo: str, number: int) -> None:
        self._graphql(_DISABLE_AUTO_MERGE, id=self._node_id(repo, number))

    def enqueue_pull(self, repo: str, number: int, head: str) -> dict[str, Any]:
        try:
            data = self._graphql(_ENQUEUE, id=self._node_id(repo, number), head=head)
            entry = (data.get("enqueuePullRequest") or {}).get("mergeQueueEntry")
            if not entry:  # An error GraphQL files as NOT_FOUND still returns data.
                raise GitHubRefused(200, f"GitHub made no merge queue entry for #{number}")
        except GitHubRefused:
            # Whatever GitHub's wording, the head moved only if the pull request says so.
            current = (self.pull(repo, number) or {}).get("head")
            if current and current != head:
                raise HeadMoved(current) from None
            raise
        return {"state": entry.get("state"), "position": entry.get("position")}

    def dequeue_pull(self, repo: str, number: int) -> None:
        data = self._graphql(_DEQUEUE, id=self._node_id(repo, number))
        if data.get("dequeuePullRequest") is None:
            raise GitHubRefused(200, f"GitHub did not take #{number} out of the merge queue")

    def create_revert(self, repo: str, number: int, title: str, body: str) -> int:
        data = self._graphql(_REVERT, id=self._node_id(repo, number), title=title, body=body)
        return int(data["revertPullRequest"]["revertPullRequest"]["number"])

    def _node_id(self, repo: str, number: int) -> str:
        return str(self._call("GET", f"/repos/{repo}/pulls/{number}")["node_id"])

    def create_check_run(self, repo: str, head: str, run: dict[str, Any]) -> None:
        payload: dict[str, Any] = {
            "name": run["name"],
            "head_sha": head,
            "status": "completed",
            "conclusion": run["conclusion"],
            "output": {"title": run["name"], "summary": run.get("summary") or run["name"]},
        }
        if run.get("externalId"):
            payload["external_id"] = str(run["externalId"])
        self._call("POST", f"/repos/{repo}/check-runs", json=payload)

    def rerun_workflow(self, repo: str, run_id: int) -> None:
        response = self._send("POST", f"/repos/{repo}/actions/runs/{run_id}/rerun")
        if response.status_code not in (200, 201, 204):
            message = _message(response)
            lowered = message.lower()
            if response.status_code == 401 or (
                response.status_code == 403
                and ("resource not accessible by integration" in lowered or "permission" in lowered)
            ):
                message = f"grant Actions: Write on the gateway App: {message}"
            raise GitHubRefused(response.status_code, message)

    def set_variable(self, repo: str, name: str, value: str) -> None:
        response = self._send(
            "PATCH",
            f"/repos/{repo}/actions/variables/{quote(name, safe='')}",
            json={"name": name, "value": value},
        )
        if response.status_code == 404:
            self._call(
                "POST", f"/repos/{repo}/actions/variables", json={"name": name, "value": value}
            )
        elif response.status_code != 204:
            raise GitHubRefused(response.status_code, _message(response))


# ── shapes ─────────────────────────────────────────────────────────────────


def _login(user: dict[str, Any] | None) -> str | None:
    """A login as REST spells it: GraphQL drops a bot's ``[bot]`` suffix, so add it back."""
    if not user:
        return None
    login = user.get("login")
    bot = user.get("__typename") == "Bot" or user.get("type") == "Bot"
    return f"{login}[bot]" if bot and login and not login.endswith("[bot]") else login


def _issue_author(node: dict[str, Any]) -> dict[str, Any]:
    """An issue's author as REST spells it, with GraphQL's actor type (User, Bot, Mannequin,
    ...) and a user's or a bot's numeric account id: a reader that trusts an author must tell a
    user from any other actor of the same login, and an account from another that took its
    login after a rename (#4168). A type or id GitHub does not give is left out."""
    actor = node.get("author") or {}
    found: dict[str, Any] = {"login": _login(actor or None)}
    if actor.get("__typename"):
        found["type"] = actor["__typename"]
    number = actor.get("databaseId")
    if isinstance(number, int) and not isinstance(number, bool):
        found["id"] = number
    found["association"] = node["authorAssociation"]
    return found


def _accepter(actor: object, owner: str | None, bot: str) -> bool:
    """Whether ``actor`` is the owner, as a ``User``, or the App, as a ``Bot``: a Mannequin or
    an organisation with the owner's login is not the owner, and no user's login is the App."""
    if not isinstance(actor, dict) or not isinstance(actor.get("login"), str):
        return False
    kind = actor.get("__typename")
    if kind == "User":
        return owner is not None and actor["login"].lower() == owner.lower()
    return kind == "Bot" and (_login(actor) or "").lower() == bot.lower()


def _accepted_add(event: dict[str, Any]) -> bool:
    return (
        event.get("__typename") == "LabeledEvent"
        and (event.get("label") or {}).get("name") == ACCEPTED
    )


def _older_needed(events: list[dict[str, Any]]) -> bool:
    """Whether events older than ``events`` (oldest first) could change the dated acceptance:
    no ``intake:accepted`` add is among them yet, or the oldest shares the latest add's second,
    so another actor's add in that second may sit on the page before."""
    adds = [e.get("createdAt") for e in events if _accepted_add(e)]
    if not adds:
        return True
    dated = [at for at in adds if isinstance(at, str) and at]
    if len(dated) < len(adds):
        return False  # An add GitHub does not date leaves the acceptance undated anyway.
    return not events[0].get("createdAt") or events[0]["createdAt"] >= max(dated)


def _intake_nodes(connection: dict[str, Any]) -> tuple[list[dict[str, Any]], bool]:
    """A page's intake events, and whether any is missing: ``nodes`` not a list, or an event
    GitHub gave as null, as it may with partial data."""
    nodes = connection.get("nodes")
    if not isinstance(nodes, list):
        return [], True
    events = [e for e in nodes if isinstance(e, dict)]
    return events, len(events) != len(nodes)


def _intake_times(
    node: dict[str, Any], owner: str | None, bot: str
) -> tuple[str | None, str | None]:
    """When ``intake:accepted`` was last added, and when the title or body was last edited:
    each None when GitHub's answer does not show it.

    Only an acceptance the owner or the App added counts (#4343): when anyone else added the
    label last, as a collaborator with triage permission can on GitHub, the acceptance is
    undated and the issue stays held. GitHub dates events to the second, so when another
    actor's add shares the last second, which came last is unknown and it is undated too."""
    events = [e for e in ((node.get("intakeEvents") or {}).get("nodes") or []) if e]
    added = [e for e in events if _accepted_add(e)]
    if not all(e.get("createdAt") for e in added):
        added = []  # An add GitHub does not date may be the latest: none counts.
    latest = max((e["createdAt"] for e in added), default=None)
    final = [e for e in added if e["createdAt"] == latest]
    owned = bool(final) and all(_accepter(e.get("actor"), owner, bot) for e in final)
    accepted = [latest] if latest is not None and owned else []
    edits = [
        e["createdAt"]
        for e in events
        if e.get("__typename") == "RenamedTitleEvent" and e.get("createdAt")
    ]
    if node.get("lastEditedAt"):
        edits.append(node["lastEditedAt"])
    return (max(accepted) if accepted else None, max(edits) if edits else None)


def _parent(node: dict[str, Any] | None, repo: str) -> int | str | None:
    """A parent's number in ``repo``, or ``owner/name#number`` for one in another repository."""
    if not node:
        return None
    where = (node.get("repository") or {}).get("nameWithOwner", "")
    return int(node["number"]) if where.lower() == repo.lower() else f"{where}#{node['number']}"


def _comment_shape(node: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": node["databaseId"],
        "author": _login(node.get("author")),
        "at": node["createdAt"],
        "body": node["body"],
    }


def _rest_comment(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "author": _login(row.get("user")),
        "at": row["created_at"],
        "updated": row.get("updated_at") or row["created_at"],
        "body": row.get("body") or "",
    }


def _pull_shape(node: dict[str, Any], bot: str, repo: str | None = None) -> dict[str, Any]:
    mergeable = node.get("mergeable") or "UNKNOWN"
    if mergeable != "CONFLICTING" and node.get("mergeStateStatus") == "BLOCKED":
        mergeable = "BLOCKED"
    fork = bool(node.get("isCrossRepository"))
    author = _login(node.get("author"))
    closing = node.get("closingIssuesReferences") or {}
    local_closes: list[int] = []
    foreign_closes: list[str] = []
    for issue in closing.get("nodes") or []:
        if issue is None:
            foreign_closes.append("<unreadable>")
            continue
        num = issue["number"]
        ref_repo = (issue.get("repository") or {}).get("nameWithOwner")
        if repo and ref_repo and ref_repo.lower() != repo.lower():
            foreign_closes.append(f"{ref_repo}#{num}")
        else:
            local_closes.append(num)
    closes_truncated = bool((closing.get("pageInfo") or {}).get("hasNextPage"))
    shape: dict[str, Any] = {
        "number": node["number"],
        "state": node["state"].lower(),
        # A fork's branch is not this repository's: ":" keeps it from matching any branch.
        "branch": f"fork:{node['headRefName']}" if fork else node["headRefName"],
        "base": node.get("baseRefName") or "main",
        "head": node["headRefOid"],
        "title": node["title"],
        "body": node["body"],
        "author": author,
        "draft": bool(node.get("isDraft")),
        "labels": [label["name"] for label in node["labels"]["nodes"]],
        "mergeable": mergeable,
        "mergedAt": node.get("mergedAt"),
        "autoMerge": node.get("autoMergeRequest") is not None,
        "closes": local_closes,
        **({"foreignCloses": foreign_closes} if foreign_closes else {}),
        **({"closesTruncated": True} if closes_truncated else {}),
        "checks": [],
    }
    entry = node.get("mergeQueueEntry") or {}
    removed = ((node.get("timelineItems") or {}).get("nodes") or [None])[-1]
    if node.get("isMergeQueueEnabled") or node.get("isInMergeQueue") or entry or removed:
        # Only where the base has a merge queue, as GitHub says; absent everywhere else.
        group_head = (entry.get("headCommit") or {}).get("oid")
        shape["mergeQueue"] = {
            "required": bool(node.get("isMergeQueueEnabled")),
            "queued": bool(node.get("isInMergeQueue") or entry),
            **({"state": entry["state"]} if entry.get("state") else {}),
            **({"position": entry["position"]} if entry.get("position") is not None else {}),
            **({"groupHead": group_head} if group_head else {}),
        }
        if removed:  # The last time a queue let it go: a merge is logged as one too.
            before_oid = (removed.get("beforeCommit") or {}).get("oid")
            shape["mergeQueue"]["removed"] = {
                "at": removed.get("createdAt"),
                "reason": removed.get("reason"),
                **({"commit": before_oid} if before_oid else {}),
            }
    revert = _REVERT_BRANCH.match(node["headRefName"] or "")
    if revert and not fork and author == bot:  # Only the gateway's own reverts count.
        shape["revertOf"] = int(revert.group(1))
    return shape


def _check_shape(row: dict[str, Any]) -> dict[str, Any]:
    status = row["status"]
    details_url = row.get("details_url")
    html_url = row.get("html_url")
    suite_id = (row.get("check_suite") or {}).get("id")
    app = row.get("app") or {}
    app_id = app.get("id")
    external_id = row.get("external_id")
    return {
        "id": row["id"],
        "name": row["name"],
        "status": status,
        "conclusion": row.get("conclusion"),
        "app": _login({"login": app.get("slug"), "type": "Bot"}),
        **({"appId": app_id} if isinstance(app_id, int) and not isinstance(app_id, bool) else {}),
        **({"externalId": str(external_id)} if external_id else {}),
        "queuedAt": row.get("started_at"),
        "completedAt": row.get("completed_at"),
        "runner": None if status == "queued" else "assigned",
        **({"detailsUrl": str(details_url)} if details_url else {}),
        **({"htmlUrl": str(html_url)} if html_url else {}),
        **({"checkSuiteId": suite_id} if suite_id is not None else {}),
    }


def _target(issue: dict[str, Any]) -> str:
    kind = "pr" if issue.get("pull_request") else "issue"
    return f"{kind}#{issue.get('number')}"


def _comment_target(row: dict[str, Any]) -> str:
    number = int(row["issue_url"].rsplit("/", 1)[1])
    kind = "pr" if "/pull/" in (row.get("html_url") or "") else "issue"
    return f"{kind}#{number}"


def _owner_name(repo: str) -> dict[str, Any]:
    owner, _, name = repo.partition("/")
    return {"owner": owner, "name": name}


def _short(ref: str) -> str:
    """A ref as a URL path: without ``refs/``, each segment percent-encoded, and refused if
    a segment could climb out of the repository's path."""
    segments = ref.removeprefix("refs/").split("/")
    if any(segment in {"", ".", ".."} for segment in segments):
        raise GitHubRefused(0, f"{ref!r} is not a ref the gateway reads")
    return "/".join(quote(segment, safe="") for segment in segments)


def _path(url: str) -> str:
    return url.split("?", 1)[0]


def _message(response: httpx.Response) -> str:
    try:
        return response.json().get("message") or f"HTTP {response.status_code}"
    except ValueError:
        return f"HTTP {response.status_code}"


def _rate_limited(response: httpx.Response) -> bool:
    """A primary or secondary rate limit: wait and repeat, as for an outage."""
    if response.status_code == 429:
        return True
    if response.status_code == 403:
        remaining = response.headers.get("x-ratelimit-remaining")
        return remaining == "0" or "rate limit" in _message(response).lower()
    return False


def _redact(text: str) -> str:
    # A classic token is 36 alphanumerics after its prefix.
    return re.sub(
        rf"(Authorization: Basic )\S+|{STATELESS_GITHUB_TOKEN}|gh[pousr]_[A-Za-z0-9]+",
        r"\1[redacted]",
        text,
    )


def _epoch(stamp: str) -> float:
    return datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC).timestamp()


def _budget(resource: Any) -> dict[str, Any] | None:
    if not isinstance(resource, dict):
        return None
    remaining = resource.get("remaining")
    limit = resource.get("limit")
    reset = resource.get("reset")
    if (
        isinstance(remaining, bool)
        or not isinstance(remaining, int)
        or isinstance(limit, bool)
        or not isinstance(limit, int)
        or isinstance(reset, bool)
        or not isinstance(reset, (int, float))
    ):
        return None
    reset_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(reset))
    return {"remaining": remaining, "limit": limit, "resetAt": reset_at}


_COMMENTS = """comments(last: 100) {
      pageInfo { hasPreviousPage }
      nodes { databaseId createdAt body author { __typename login } }
    }"""
_ISSUE_FIELDS = f"""number state title body createdAt closedAt authorAssociation
    author {{ __typename login ... on User {{ databaseId }} ... on Bot {{ databaseId }} }}
    labels(first: 100) {{ nodes {{ name }} }}
    assignees(first: 20) {{ nodes {{ login }} }}
    timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {{
      nodes {{ ... on ClosedEvent {{ createdAt }} }}
    }}
    {_COMMENTS}"""
_PULL_FIELDS = """number state isDraft title body headRefName baseRefName headRefOid mergeable
    mergeStateStatus mergedAt author { __typename login } autoMergeRequest { enabledAt }
    isMergeQueueEnabled isInMergeQueue mergeQueueEntry { state position headCommit { oid } }
    timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
      nodes { ... on RemovedFromMergeQueueEvent { createdAt reason beforeCommit { oid } } }
    }
    isCrossRepository
    labels(first: 100) { nodes { name } }
    closingIssuesReferences(first: 20) {
      pageInfo { hasNextPage }
      nodes { number repository { nameWithOwner } }
    }"""

#: Only the one-issue read asks who closes it, its type, parent and sub-issues, and when it
#: was accepted and edited: in a scan they would multiply every page's cost.
_INTAKE_NODES = """pageInfo { hasPreviousPage startCursor }
      nodes {
        __typename
        ... on LabeledEvent { createdAt label { name } actor { __typename login } }
        ... on RenamedTitleEvent { createdAt }
      }"""
_CLOSED_BY = (
    """closedByPullRequestsReferences(first: 50, includeClosedPrs: true) {
      pageInfo { hasNextPage }
      nodes { number repository { nameWithOwner } }
    }
    lastEditedAt
    intakeEvents: timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
      {_INTAKE_NODES}
    }
    issueType { name }
    parent { number repository { nameWithOwner } }
    subIssuesSummary { total }
    """.replace("{_INTAKE_NODES}", _INTAKE_NODES)
    + issue_refs.DELETIONS
)
#: The intake events before ``$before``, paged back by ``_older_intake_events``.
_INTAKE_PAGE_QUERY = """query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      intakeEvents: timelineItems(last: 100, before: $before,
                                  itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
        {_INTAKE_NODES}
      }
    }
  }
}""".replace("{_INTAKE_NODES}", _INTAKE_NODES)
_ISSUE_TYPES = (
    "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) "
    "{ issueTypes(first: 100) { nodes { name isEnabled } } } }"
)
_ISSUE_QUERY = (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, "
    f"name: $name) {{ issue(number: $number) {{ {_ISSUE_FIELDS} {_CLOSED_BY} }} }} }}"
)
_ISSUES_QUERY = (
    "query($owner: String!, $name: String!, $states: [IssueState!], $cursor: String) { "
    "repository(owner: $owner, name: $name) { issues(first: 50, after: $cursor, states: $states, "
    f"orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ pageInfo {{ hasNextPage endCursor }} "
    f"nodes {{ {_ISSUE_FIELDS} }} }} }} }}"
)
_PULL_QUERY = (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, "
    f"name: $name) {{ pullRequest(number: $number) {{ {_PULL_FIELDS} }} }} }}"
)
_PULLS_QUERY = (
    "query($owner: String!, $name: String!, $states: [PullRequestState!], $cursor: String) { "
    "repository(owner: $owner, name: $name) { pullRequests(first: 50, after: $cursor, "
    "states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage "
    f"endCursor }} nodes {{ {_PULL_FIELDS} }} }} }} }}"
)
_BRANCH_PULLS_QUERY = (
    "query($owner: String!, $name: String!, $branch: String!, $cursor: String) { "
    "repository(owner: $owner, name: $name) { pullRequests(first: 50, after: $cursor, "
    "headRefName: $branch, states: [OPEN, CLOSED, MERGED]) { pageInfo { hasNextPage endCursor } "
    f"nodes {{ {_PULL_FIELDS} }} }} }} }}"
)
_ENABLE_AUTO_MERGE = (
    "mutation($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID!, $body: String) { "
    "enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: $method, "
    "expectedHeadOid: $head, commitBody: $body}) { clientMutationId } }"
)
_DISABLE_AUTO_MERGE = (
    "mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) "
    "{ clientMutationId } }"
)
_MARK_READY = (
    "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) "
    "{ clientMutationId } }"
)
_ENQUEUE = (
    "mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, "
    "expectedHeadOid: $head}) { mergeQueueEntry { state position } } }"
)
_DEQUEUE = "mutation($id: ID!) { dequeuePullRequest(input: {id: $id}) { clientMutationId } }"
_REVERT = (
    "mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: "
    "{pullRequestId: $id, title: $title, body: $body}) { revertPullRequest { number } } }"
)
