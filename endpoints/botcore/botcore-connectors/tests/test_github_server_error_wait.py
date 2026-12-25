"""How long the GitHub connector waits before it retries a server error."""

from __future__ import annotations

import time
from unittest.mock import patch

import httpx
import pytest

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github import GitHubConnector


async def _longest_wait(
    headers: dict[str, str],
    status: int = 502,
    path: str = "/repos/octocat/hello-world/issues",
) -> float:
    """The longest sleep before a read that met one error is answered."""
    answers = [httpx.Response(status, headers=headers), httpx.Response(200, json={})]
    waits: list[float] = []

    async def record(seconds: float) -> None:
        waits.append(seconds)

    connector = GitHubConnector(GitHubConnectorConfig())
    connector._client = httpx.AsyncClient(
        base_url="https://api.github.com",
        transport=httpx.MockTransport(lambda _request: answers.pop(0)),
    )
    with patch("botcore_connectors.base.asyncio.sleep", record):
        result = await connector.gh_api_call("GET", path)
    await connector.close()
    assert result.success
    return max(waits)


async def test_a_502_without_rate_headers_waits_seconds() -> None:
    assert await _longest_wait({}) < 60


async def test_a_502_with_requests_left_waits_seconds() -> None:
    in_an_hour = str(int(time.time()) + 3600)
    wait = await _longest_wait({"X-RateLimit-Remaining": "4999", "X-RateLimit-Reset": in_an_hour})
    assert wait < 60, f"waited about {round(wait / 60)} minutes for the rate limit to reset"


@pytest.mark.parametrize(
    ("status", "remaining", "path"),
    [
        (429, "4999", "/repos/octocat/hello-world/issues"),
        (502, "0", "/repos/octocat/hello-world/issues"),
        (502, "0", "/search/code"),
    ],
)
async def test_a_reached_limit_waits_for_the_reset(status: int, remaining: str, path: str) -> None:
    in_an_hour = str(int(time.time()) + 3600)
    headers = {"X-RateLimit-Remaining": remaining, "X-RateLimit-Reset": in_an_hour}
    assert await _longest_wait(headers, status, path) > 3500
