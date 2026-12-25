"""Which pull requests github_pr_list says are merged."""

from __future__ import annotations

from typing import Any

import httpx

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github_commands import create_github_commands

# GitHub's list endpoint gives `merged_at` and no `merged`; only a single pull request has both.
MERGED = {"number": 1, "title": "Landed", "state": "closed", "merged_at": "2026-12-01T10:00:00Z"}
CLOSED = {"number": 2, "title": "Dropped", "state": "closed", "merged_at": None}


async def _merged_by_number() -> dict[int, bool]:
    made = create_github_commands(GitHubConnectorConfig(default_repo="octocat/hello-world"))
    made.connector._client = httpx.AsyncClient(
        base_url="https://api.github.com",
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, json=[MERGED, CLOSED])),
    )
    pr_list = next(c for c in made.commands if c.__name__ == "github_pr_list")
    result: Any = await pr_list(state="closed")
    await made.connector.close()
    return {pr["number"]: pr["merged"] for pr in result.data}


async def test_a_closed_pull_request_is_not_merged() -> None:
    assert (await _merged_by_number())[2] is False


async def test_a_merged_pull_request_is_merged() -> None:
    merged = (await _merged_by_number())[1]
    assert merged is True, "a merged pull request is listed as not merged"
