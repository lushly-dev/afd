"""How long each of two overlapping calls on one GitHub connector waits to retry."""

from __future__ import annotations

import asyncio
import time
from unittest.mock import patch

import httpx
import pytest

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github import GitHubConnector

NORMAL = "/repos/octocat/hello-world/issues"
SEARCH = "/search/code"
UNTIL_RESET = {NORMAL: 3600, SEARCH: 60}


async def _waits(held: str, statuses: dict[str, int]) -> dict[str, list[float]]:
    """Each call's sleeps, when the other call runs while GitHub holds `held`'s first answer."""
    now = int(time.time())
    asked, release = asyncio.Event(), asyncio.Event()
    requests: dict[str, int] = {NORMAL: 0, SEARCH: 0}
    waits: dict[str, list[float]] = {NORMAL: [], SEARCH: []}

    async def answer(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        requests[path] += 1
        first = requests[path] == 1
        if first and path == held:
            asked.set()
            await release.wait()
        status = statuses[path] if first else 200
        # The held call's 429 leaves requests over, so only its own status marks the limit.
        used_up = statuses[path] == 429 and path != held
        headers = {
            "X-RateLimit-Remaining": "0" if used_up else "20",
            "X-RateLimit-Reset": str(now + UNTIL_RESET[path]),
        }
        return httpx.Response(status, headers=headers, json={})

    async def record(seconds: float) -> None:
        task = asyncio.current_task()
        assert task is not None
        waits[task.get_name()].append(seconds)

    connector = GitHubConnector(GitHubConnectorConfig())
    connector._client = httpx.AsyncClient(
        base_url="https://api.github.com", transport=httpx.MockTransport(answer)
    )
    other = SEARCH if held == NORMAL else NORMAL
    with patch("botcore_connectors.base.asyncio.sleep", record):
        held_call = asyncio.create_task(connector.gh_api_call("GET", held), name=held)
        await asked.wait()
        other_call = asyncio.create_task(connector.gh_api_call("GET", other), name=other)
        other_result = await other_call
        release.set()
        held_result = await held_call
    await connector.close()
    assert held_result.success and other_result.success
    return waits


@pytest.mark.parametrize(
    ("held", "statuses"),
    [
        pytest.param(NORMAL, {NORMAL: 429, SEARCH: 200}, id="normal-429-while-a-search-runs"),
        pytest.param(SEARCH, {NORMAL: 200, SEARCH: 429}, id="search-429-while-a-normal-call-runs"),
        pytest.param(NORMAL, {NORMAL: 502, SEARCH: 429}, id="normal-502-while-a-search-gets-429"),
        pytest.param(SEARCH, {NORMAL: 429, SEARCH: 502}, id="search-502-while-a-normal-gets-429"),
        pytest.param(NORMAL, {NORMAL: 429, SEARCH: 502}, id="normal-429-while-a-search-gets-502"),
        pytest.param(SEARCH, {NORMAL: 502, SEARCH: 429}, id="search-429-while-a-normal-gets-502"),
    ],
)
async def test_each_call_waits_by_its_own_limit_and_status(
    held: str, statuses: dict[str, int]
) -> None:
    waits = await _waits(held, statuses)
    # A reached limit waits for its own reset; a server error waits the 2-second backoff.
    seconds = {path: {200: [], 429: [UNTIL_RESET[path]], 502: [2]} for path in statuses}
    for path, status in statuses.items():
        assert waits[path] == pytest.approx(seconds[path][status], abs=5), path
