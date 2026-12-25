"""What github_search_issues asks GitHub for, whose issue search covers pull requests too."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from botcore_connectors.config import GitHubConnectorConfig
from botcore_connectors.github_commands import create_github_commands


async def _search(query: str, **options: Any) -> tuple[Any, list[str]]:
    """The command's result, and the query of each request it sent."""
    sent: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(request.url.params["q"])
        return httpx.Response(200, json={"total_count": 0, "items": []})

    made = create_github_commands(GitHubConnectorConfig())
    made.connector._client = httpx.AsyncClient(
        base_url="https://api.github.com", transport=httpx.MockTransport(answer)
    )
    search = next(c for c in made.commands if c.__name__ == "github_search_issues")
    result = await search(query, **options)
    await made.connector.close()
    return result, sent


@pytest.mark.parametrize(
    ("options", "terms"),
    [
        ({}, {"login", "is:issue"}),
        (
            {"repo": "octocat/hello-world", "state": "open"},
            {"login", "is:issue", "repo:octocat/hello-world", "state:open"},
        ),
    ],
)
async def test_only_issues_are_asked_for(options: dict[str, str], terms: set[str]) -> None:
    _, sent = await _search("login", **options)
    assert [set(query.split()) for query in sent] == [terms]


@pytest.mark.parametrize(
    "query",
    [
        "login is:pr",
        "is:pull-request login",
        "type:pr",
        "login IS:PR",
        'login is:"pr"',
        "(is:issue OR is:pr) login",
    ],
)
async def test_a_query_for_pull_requests_is_refused_before_any_request(query: str) -> None:
    result, sent = await _search(query)
    assert sent == []
    assert result.error.code == "INPUT_VALIDATION_FAILED"
    assert "searches issues only" in result.error.suggestion


@pytest.mark.parametrize(
    "query",
    ["login -is:pr", '"is:pr" fails', 'label:"needs is:pr"', "is:private", "type:project"],
)
async def test_a_query_that_only_resembles_one_for_pull_requests_is_sent(query: str) -> None:
    result, sent = await _search(query)
    assert result.success is True
    assert len(sent) == 1
