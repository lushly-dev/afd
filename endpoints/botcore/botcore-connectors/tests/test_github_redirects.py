"""Redirect handling and created-item validation for the GitHub connector."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
import pytest

from botcore_connectors.base import ConnectorBase, ConnectorContext
from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github_commands import GitHubCommandSet, create_github_commands

GH = "https://api.github.com"

WRITE_COMMANDS: list[tuple[str, tuple[Any, ...], str, str, str]] = [
    (
        "github_issue_create",
        ("Broken build",),
        f"{GH}/repositories/42/issues",
        "Created issue in octocat/hello-world",
        "number",
    ),
    (
        "github_issue_comment",
        (1, "Seen"),
        f"{GH}/repositories/42/issues/1/comments",
        "Commented on octocat/hello-world#1",
        "id",
    ),
    (
        "github_pr_create",
        ("Fix redirect", "fix", "main"),
        f"{GH}/repositories/42/pulls",
        "Created PR in octocat/hello-world",
        "number",
    ),
    (
        "github_pr_review",
        (1, "APPROVE"),
        f"{GH}/repositories/42/pulls/1/reviews",
        "Reviewed PR octocat/hello-world#1",
        "id",
    ),
]


def _cmd_by_name(cmds: GitHubCommandSet, name: str) -> Callable[..., Any]:
    return next(c for c in cmds.commands if c.__name__ == name)


async def _run_command(
    name: str,
    args: tuple[Any, ...],
    handler: Callable[[httpx.Request], httpx.Response],
    *,
    kwargs: dict[str, Any] | None = None,
) -> tuple[Any, list[httpx.Request]]:
    """Invoke one GitHub command against a simulated transport and record all requests."""
    sent: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return handler(request)

    made = create_github_commands(GitHubConnectorConfig(default_repo="octocat/hello-world"))
    made.connector._client = httpx.AsyncClient(base_url=GH, transport=httpx.MockTransport(record))
    try:
        result = await _cmd_by_name(made, name)(*args, **(kwargs or {}))
    finally:
        await made.connector.close()
    return result, sent


# ---------------------------------------------------------------------------
# Redirected writes fail and are never repeated at the new address
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("status", [301, 302, 307, 308])
@pytest.mark.parametrize(
    ("name", "args", "new_address", "_done", "_id_key"),
    WRITE_COMMANDS,
    ids=[row[0] for row in WRITE_COMMANDS],
)
async def test_redirected_write_fails_without_repeating(
    status: int,
    name: str,
    args: tuple[Any, ...],
    new_address: str,
    _done: str,
    _id_key: str,
) -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status,
            json={"message": "Moved Permanently", "url": new_address},
            headers={"Location": new_address},
        )

    result, sent = await _run_command(name, args, answer)

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "WRITE_REDIRECTED"
    assert result.error.retryable is False
    assert "nothing was written" in result.error.message.lower()
    assert "renamed" in result.error.message.lower()
    assert new_address in result.error.suggestion


async def test_redirected_write_without_location_still_fails() -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(301, json={"message": "Moved Permanently"})

    result, sent = await _run_command("github_issue_create", ("Broken build",), answer)

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "WRITE_REDIRECTED"
    assert result.error.retryable is False
    assert "nothing was written" in result.error.message.lower()
    assert "renamed" in result.error.message.lower()
    assert result.error.suggestion
    assert "None" not in result.error.suggestion


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
async def test_connector_base_never_follows_redirected_mutating_methods(method: str) -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(307, headers={"Location": "https://api.test.local/moved"})

    ctx = ConnectorContext(base_url="https://api.test.local", max_retries=0, jitter_max_seconds=0.0)
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call(method, "/items/1", json={"x": 1})
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "WRITE_REDIRECTED"
    assert "nothing was written" in result.error.message.lower()


# ---------------------------------------------------------------------------
# Reads follow redirects only within GitHub's own API address
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("status", [301, 302, 307, 308])
async def test_read_follows_redirect_within_github_api(status: int) -> None:
    new_url = f"{GH}/repositories/42/issues?state=open&page=1"
    issue = {
        "number": 7,
        "title": "Moved repo issue",
        "state": "open",
        "html_url": "https://github.com/new-org/new-repo/issues/7",
        "user": {"login": "octocat"},
        "labels": [],
    }

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/repos/octocat/hello-world/issues":
            return httpx.Response(status, headers={"Location": new_url})
        if request.url.path == "/repositories/42/issues":
            return httpx.Response(200, json=[issue])
        raise AssertionError(f"Unexpected request URL: {request.url}")

    result, sent = await _run_command("github_issue_list", (), answer)

    assert result.success is True
    assert [row["number"] for row in result.data] == [7]
    assert len(sent) == 2
    assert str(sent[1].url) == new_url


async def test_read_follows_relative_redirect_within_github_api() -> None:
    issue = {
        "number": 9,
        "title": "Relative redirect issue",
        "state": "open",
        "html_url": "https://github.com/new-org/new-repo/issues/9",
        "user": {"login": "octocat"},
        "labels": [],
    }

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/repos/octocat/hello-world/issues":
            return httpx.Response(301, headers={"Location": "/repositories/42/issues"})
        return httpx.Response(200, json=[issue])

    result, sent = await _run_command("github_issue_list", (), answer)

    assert result.success is True
    assert [row["number"] for row in result.data] == [9]
    assert len(sent) == 2
    assert str(sent[1].url) == f"{GH}/repositories/42/issues"


@pytest.mark.parametrize(
    "outside_location",
    [
        "https://evil.example/repositories/42/issues",
        "https://github.com/new-org/new-repo/issues",
        "http://api.github.com/repositories/42/issues",
        "https://api.github.com:8443/repositories/42/issues",
        "https://attacker@api.github.com/repositories/42/issues",
        "//evil.example/repositories/42/issues",
    ],
)
async def test_read_refuses_redirect_outside_github_api(outside_location: str) -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            301,
            json={"message": "Moved Permanently"},
            headers={"Location": outside_location},
        )

    result, sent = await _run_command("github_issue_list", (), answer)

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"
    assert result.error.retryable is False
    assert result.error.suggestion


async def test_read_redirect_without_location_fails_instead_of_empty_list() -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(301, json={"message": "Moved Permanently"})

    result, sent = await _run_command("github_issue_list", (), answer)

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"


async def test_read_redirect_loop_fails_after_hop_limit() -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            302,
            headers={"Location": f"{GH}/repos/octocat/hello-world/issues"},
        )

    result, sent = await _run_command("github_issue_list", (), answer)

    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"
    assert len(sent) == 6  # 1 initial + 5 hops


async def test_connector_base_enforces_base_url_path_prefix_on_read_redirect() -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(301, headers={"Location": "https://api.test.local/v2/items"})

    ctx = ConnectorContext(
        base_url="https://api.test.local/v1", max_retries=0, jitter_max_seconds=0.0
    )
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local/v1", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call("GET", "/items")
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"


async def test_connector_base_follows_in_prefix_read_redirect_without_doubling_prefix() -> None:
    sent: list[httpx.Request] = []
    target_url = "https://api.test.local/v1/moved?a=1"

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        if len(sent) == 1:
            return httpx.Response(301, headers={"Location": target_url})
        return httpx.Response(200, json={"ok": True})

    ctx = ConnectorContext(
        base_url="https://api.test.local/v1", max_retries=0, jitter_max_seconds=0.0
    )
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local/v1", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call("GET", "/items")
    finally:
        await connector.close()

    assert result.success is True
    assert result.data == {"ok": True}
    assert len(sent) == 2
    assert str(sent[1].url) == target_url


@pytest.mark.parametrize(
    "encoded_escape",
    [
        "https://api.test.local/v1/%2e%2e/v2/secret",
        "https://api.test.local/v1/%2e%2e%2fv2/secret",
        "https://api.test.local/v1/%5c../v2/secret",
    ],
)
async def test_connector_base_rejects_encoded_dot_segment_prefix_escape(
    encoded_escape: str,
) -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(301, headers={"Location": encoded_escape})

    ctx = ConnectorContext(
        base_url="https://api.test.local/v1", max_retries=0, jitter_max_seconds=0.0
    )
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local/v1", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call("GET", "/items")
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"


@pytest.mark.parametrize(
    "encoded_prefix",
    [
        "https://api.test.local/v1%2fsecret",
        "https://api.test.local/%76%31/secret",
    ],
)
async def test_connector_base_rejects_encoded_slash_prefix_mismatch(
    encoded_prefix: str,
) -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(301, headers={"Location": encoded_prefix})

    ctx = ConnectorContext(
        base_url="https://api.test.local/v1", max_retries=0, jitter_max_seconds=0.0
    )
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local/v1", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call("GET", "/items")
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"


async def test_write_303_returns_outcome_unknown() -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(303, headers={"Location": "https://api.test.local/items/9"})

    ctx = ConnectorContext(base_url="https://api.test.local", max_retries=0, jitter_max_seconds=0.0)
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call("POST", "/items", json={"name": "x"})
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "OUTCOME_UNKNOWN"
    assert result.error.retryable is False


async def test_write_non_redirect_3xx_returns_redirect_error() -> None:
    def answer(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(300, json={"message": "Multiple Choices"})

    result, sent = await _run_command("github_issue_create", ("Broken build",), answer)

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "REDIRECT_ERROR"


@pytest.mark.parametrize("malformed", ["javascript:alert(1)", "https://xn--/"])
@pytest.mark.parametrize(
    ("method", "expected_code"),
    [("GET", "REDIRECT_ERROR"), ("POST", "OUTCOME_UNKNOWN")],
)
async def test_malformed_location_header_returns_error_without_raising(
    malformed: str,
    method: str,
    expected_code: str,
) -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(301, headers={"Location": malformed})

    ctx = ConnectorContext(base_url="https://api.test.local", max_retries=2, jitter_max_seconds=0.0)
    connector = ConnectorBase(ctx)
    connector._client = httpx.AsyncClient(
        base_url="https://api.test.local", transport=httpx.MockTransport(answer)
    )
    try:
        result = await connector.api_call(method, "/items")
    finally:
        await connector.close()

    assert len(sent) == 1
    assert result.success is False
    assert result.error is not None
    assert result.error.code == expected_code
    assert result.error.retryable is False
    assert result.error.suggestion


# ---------------------------------------------------------------------------
# Accepted writes without a created item identifier are reported as unclear
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "args", "_new_address", "done", "id_key"),
    WRITE_COMMANDS,
    ids=[row[0] for row in WRITE_COMMANDS],
)
@pytest.mark.parametrize(
    "response_factory",
    [
        pytest.param(lambda _k: httpx.Response(201, json={}), id="empty-object"),
        pytest.param(lambda _k: httpx.Response(201, content=b""), id="empty-body"),
        pytest.param(lambda k: httpx.Response(201, json={k: 0}), id="zero-id"),
        pytest.param(lambda k: httpx.Response(201, json={k: True}), id="bool-id"),
        pytest.param(lambda _k: httpx.Response(201, json=[]), id="list-body"),
    ],
)
async def test_accepted_write_without_created_identifier_is_unclear(
    name: str,
    args: tuple[Any, ...],
    _new_address: str,
    done: str,
    id_key: str,
    response_factory: Callable[[str], httpx.Response],
) -> None:
    result, sent = await _run_command(name, args, lambda _req: response_factory(id_key))

    assert len(sent) == 1
    assert result.success is True
    assert result.data is None
    assert result.reasoning.startswith(f"{done}, but GitHub returned no details")
