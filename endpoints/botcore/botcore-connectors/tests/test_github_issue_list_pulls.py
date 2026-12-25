"""What github_issue_list lists when the repository has open pull requests."""

from __future__ import annotations

from typing import Any

import httpx

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github_commands import create_github_commands

ISSUE = {"number": 7, "title": "Broken build", "state": "open", "labels": []}
# GitHub's issues endpoint returns pull requests too, told apart by this key.
PULL = {"number": 8, "title": "Fix it", "state": "open", "labels": [], "pull_request": {"url": "x"}}


async def _listed(answer: list[dict[str, Any]]) -> Any:
    made = create_github_commands(GitHubConnectorConfig(default_repo="octocat/hello-world"))
    made.connector._client = httpx.AsyncClient(
        base_url="https://api.github.com",
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, json=answer)),
    )
    issue_list = next(c for c in made.commands if c.__name__ == "github_issue_list")
    result = await issue_list()
    await made.connector.close()
    return [issue["number"] for issue in result.data]


async def test_an_issue_is_listed() -> None:
    assert await _listed([ISSUE]) == [7]


async def test_a_pull_request_is_not_listed_as_an_issue() -> None:
    numbers = await _listed([ISSUE, PULL])
    assert numbers == [7], "pull request 8 is listed as an issue"


async def test_pages_hold_only_issues_and_neither_repeat_nor_skip_one() -> None:
    rows = [PULL, {**ISSUE, "number": 1}, PULL, PULL, *({**ISSUE, "number": n} for n in (2, 3, 4))]

    def answer(request: httpx.Request) -> httpx.Response:
        size = int(request.url.params["per_page"])
        start = (int(request.url.params["page"]) - 1) * size
        return httpx.Response(200, json=rows[start : start + size])

    made = create_github_commands(GitHubConnectorConfig(default_repo="octocat/hello-world"))
    made.connector._client = httpx.AsyncClient(
        base_url="https://api.github.com", transport=httpx.MockTransport(answer)
    )
    issue_list = next(c for c in made.commands if c.__name__ == "github_issue_list")
    pages = [await issue_list(page=page, page_size=2) for page in (1, 2, 3)]
    await made.connector.close()
    assert [[issue["number"] for issue in page.data] for page in pages] == [[1, 2], [3, 4], []]
