"""How the GitHub connector reports a used-up rate limit."""

from __future__ import annotations

import time
from typing import Any

import httpx
import pytest

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github import GitHubConnector


async def _code(remaining: str) -> str:
    """The error code of a 403 that says `remaining` requests are left."""
    headers = {
        "X-RateLimit-Remaining": remaining,
        "X-RateLimit-Reset": str(int(time.time()) + 600),
    }
    connector = GitHubConnector(GitHubConnectorConfig())
    connector._client = httpx.AsyncClient(
        base_url="https://api.github.com",
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(403, headers=headers, json={"message": "refused"})
        ),
    )
    result = await connector.gh_api_call("GET", "/repos/octocat/hello-world/issues")
    await connector.close()
    assert result.error is not None
    return result.error.code


async def test_a_403_with_requests_left_is_a_permission_refusal() -> None:
    assert await _code("4999") == "FORBIDDEN"


async def test_a_403_with_no_requests_left_is_a_rate_limit() -> None:
    code = await _code("0")
    assert code == "GITHUB_RATE_LIMITED", f"a used-up rate limit is reported as {code}"


async def _refusals(
    headers: dict[str, str], path: str, calls: int = 1, message: str = "refused"
) -> tuple[list[Any], int]:
    """The errors of `calls` calls that GitHub answers 403, and how many it received."""
    sent = 0

    def refuse(_request: httpx.Request) -> httpx.Response:
        nonlocal sent
        sent += 1
        return httpx.Response(403, headers=headers, json={"message": message})

    connector = GitHubConnector(GitHubConnectorConfig())
    connector._client = httpx.AsyncClient(
        base_url="https://api.github.com", transport=httpx.MockTransport(refuse)
    )
    results = [await connector.gh_api_call("GET", path) for _ in range(calls)]
    await connector.close()
    return [result.error for result in results], sent


@pytest.mark.parametrize(
    ("path", "code"),
    [
        ("/repos/octocat/hello-world/issues", "GITHUB_RATE_LIMITED"),
        ("/search/code", "GITHUB_SEARCH_RATE_LIMITED"),
    ],
)
async def test_the_403_and_the_next_call_give_the_same_remedy(path: str, code: str) -> None:
    reset = int(time.time()) + 600
    headers = {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(reset)}
    (answered, unsent), sent = await _refusals(headers, path, calls=2)
    assert sent == 1
    assert answered.code == unsent.code == code
    assert answered.suggestion == unsent.suggestion
    assert answered.retryable is True
    assert answered.message == "HTTP 403: refused"


async def test_a_403_with_retry_after_is_a_secondary_rate_limit() -> None:
    headers = {"X-RateLimit-Remaining": "4999", "Retry-After": "60"}
    (error,), _ = await _refusals(headers, "/repos/octocat/hello-world/issues")
    assert error.code == "GITHUB_RATE_LIMITED"
    assert error.suggestion == "Wait 60 seconds before trying again"


SECONDARY_LIMIT = "You have exceeded a secondary rate limit"


@pytest.mark.parametrize("path", ["/repos/octocat/hello-world/issues", "/search/code"])
async def test_a_403_that_names_the_secondary_limit_is_a_rate_limit(path: str) -> None:
    message = f"{SECONDARY_LIMIT}. Please wait a few minutes before you try again."
    (error,), sent = await _refusals({"X-RateLimit-Remaining": "4900"}, path, message=message)
    assert error.code == "GITHUB_RATE_LIMITED", f"a secondary limit is reported as {error.code}"
    assert error.suggestion == "Wait 60 seconds before trying again"
    assert error.retryable is True
    assert error.message == f"HTTP 403: {message}"
    assert sent == 1


async def test_retry_after_wins_over_the_minute_for_an_unstated_wait() -> None:
    headers = {"X-RateLimit-Remaining": "4900", "Retry-After": "90"}
    (error,), sent = await _refusals(headers, "/search/code", message=SECONDARY_LIMIT)
    assert error.code == "GITHUB_RATE_LIMITED"
    assert error.suggestion == "Wait 90 seconds before trying again"
    assert sent == 1


@pytest.mark.parametrize(
    "message",
    [
        "Resource not accessible by integration",
        "Your plan does not include this; it would exceed the spending limit",
    ],
)
async def test_a_403_for_a_permission_stays_forbidden(message: str) -> None:
    path = "/repos/octocat/hello-world/issues"
    (error,), sent = await _refusals({"X-RateLimit-Remaining": "4900"}, path, message=message)
    assert error.code == "FORBIDDEN"
    assert error.retryable is False
    assert sent == 1
