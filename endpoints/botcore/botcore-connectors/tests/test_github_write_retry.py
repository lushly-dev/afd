"""A write whose answer is lost is not sent again."""

from __future__ import annotations

import json
from unittest.mock import patch

import httpx

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github_commands import create_github_commands

GONE = httpx.ReadTimeout("no answer in 30 s")


async def _create(*, lose_first_answer: bool) -> list[str]:
    """Create one issue on a fake GitHub that stores every issue it is sent."""
    stored: list[str] = []

    def github(request: httpx.Request) -> httpx.Response:
        stored.append(json.loads(request.content)["title"])
        if lose_first_answer and len(stored) == 1:
            raise GONE
        return httpx.Response(201, json={"number": len(stored), "title": stored[-1]})

    async def no_wait(_seconds: float) -> None:
        return None

    made = create_github_commands(GitHubConnectorConfig(default_repo="octocat/hello-world"))
    made.connector._client = httpx.AsyncClient(
        base_url="https://api.github.com", transport=httpx.MockTransport(github)
    )
    issue_create = next(c for c in made.commands if c.__name__ == "github_issue_create")
    with patch("botcore_connectors.base.asyncio.sleep", no_wait):
        await issue_create("Broken build")
    await made.connector.close()
    return stored


async def test_an_answered_create_is_sent_once() -> None:
    assert await _create(lose_first_answer=False) == ["Broken build"]


async def test_a_create_whose_answer_is_lost_is_not_sent_again() -> None:
    stored = await _create(lose_first_answer=True)
    assert stored == ["Broken build"], f"GitHub holds {len(stored)} issues for one create"
