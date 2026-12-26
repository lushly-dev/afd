"""The App adapter against a mock GitHub: credentials, shapes, refusals and pushes."""

from __future__ import annotations

import base64
import json
import os
import subprocess
from pathlib import Path

import httpx
import jwt
import pytest
from click.testing import CliRunner
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from botcore_factory.gateway.cli import admin_cli
from botcore_factory.gateway.github import (
    AlreadyMergeable,
    GitHubRefused,
    GitHubUnavailable,
    HeadMoved,
    MergeMethodNotAllowed,
    UnusableFile,
)
from botcore_factory.gateway.github_app import GitHubApp, read_private_key
from botcore_factory.gateway.uploads import ensure_mirror, mirror_path

REPO = "example-org/example-repo"
BOT = "example-factory[bot]"
OWNER = "owner@example.com"
OWNER_LOGIN = "example-owner"
#: A branch's commits as GitHub lists them: its own, then a base merge by the factory.
COMMITS = [
    {
        "parents": [{"sha": "p1"}],
        "commit": {
            "message": "fix: a\n\nWhy.\n\nCo-authored-by: X <x@example.com>\nAssisted-by: Codex"
        },
    },
    {"parents": [{"sha": "p2"}, {"sha": "p3"}], "commit": {"message": "Merge origin/main"}},
]
SQUASH_BODY = "fix: a\n\nWhy.\n\nAssisted-by: Codex"


@pytest.fixture(scope="module")
def key_pair():
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    return pem, private.public_key()


class Clock:
    def __init__(self) -> None:
        self.at = 1_900_000_000.0

    def __call__(self) -> float:
        return self.at


class MockGitHub:
    """Routes requests to handlers; records each request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.routes: dict[tuple[str, str], object] = {}
        self.graphql: list = []
        self.tokens = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if path.endswith("/access_tokens"):
            self.tokens += 1
            return httpx.Response(
                201, json={"token": f"ghs_token{self.tokens}", "expires_at": "2030-03-17T18:33:20Z"}
            )
        if path == "/graphql":
            answer = self.graphql.pop(0)
            if isinstance(answer, httpx.Response):
                return answer
            return httpx.Response(200, json=answer)
        handler = self.routes.get((request.method, path))
        if handler is None:
            return httpx.Response(404, json={"message": "Not Found"})
        if callable(handler):
            return handler(request)
        return handler


@pytest.fixture
def github(key_pair, tmp_path):
    mock = MockGitHub()
    clock = Clock()
    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "data",
        transport=httpx.MockTransport(mock),
        clock=clock,
        owner=OWNER_LOGIN,
    )
    return app, mock, clock


def test_the_installation_token_is_made_from_a_signed_jwt_and_reused(github, key_pair):
    app, mock, clock = github
    mock.routes[("GET", f"/repos/{REPO}/actions/variables/X")] = httpx.Response(
        200, json={"name": "X", "value": "1"}
    )
    assert app.variable(REPO, "X") == "1"
    assert app.variable(REPO, "X") == "1"
    exchange, first, second = mock.requests
    claims = jwt.decode(
        exchange.headers["Authorization"].removeprefix("Bearer "),
        key_pair[1],
        algorithms=["RS256"],
        options={"verify_exp": False, "verify_iat": False},  # Signed at the test's clock.
    )
    assert claims["iss"] == "5" and claims["exp"] - claims["iat"] <= 600
    assert exchange.url.path == "/app/installations/7/access_tokens"
    assert first.headers["Authorization"] == second.headers["Authorization"] == "Bearer ghs_token1"
    clock.at = 1_900_000_000 + 3600 * 24 * 365 * 10  # Past the token's expiry.
    app.variable(REPO, "X")
    assert mock.tokens == 2


def _issue(number, *, author="owner", typename="User", comments=(), state="OPEN", more=False):
    return {
        "number": number,
        "state": state,
        "title": f"Issue {number}",
        "body": "Body",
        "authorAssociation": "OWNER",
        "author": {"__typename": typename, "login": author},
        "labels": {"nodes": [{"name": "status:planned"}]},
        "assignees": {"nodes": []},
        "comments": {"pageInfo": {"hasPreviousPage": more}, "nodes": list(comments)},
    }


def _page(kind, nodes, next_page=False):
    return {
        "data": {
            "repository": {
                kind: {
                    "pageInfo": {"hasNextPage": next_page, "endCursor": "c1"},
                    "nodes": nodes,
                }
            }
        }
    }


def test_issues_carry_their_comments_and_a_bot_s_login_as_rest_spells_it(github):
    app, mock, _ = github
    comment = {
        "databaseId": 11,
        "createdAt": "2030-02-03T08:10:00Z",
        "body": "<!-- botcore-factory:claim {} -->",
        "author": {"__typename": "Bot", "login": "example-factory"},
    }
    mock.graphql += [
        _page("issues", [_issue(102, comments=[comment])], next_page=True),
        _page("issues", [_issue(101)]),
        _page("issues", [_issue(90, state="CLOSED")]),
    ]
    issues = app.issues(REPO)
    assert [i["number"] for i in issues] == [90, 101, 102]
    assert issues[0]["state"] == "closed"
    assert issues[2]["comments"] == [
        {"id": 11, "author": BOT, "at": "2030-02-03T08:10:00Z", "body": comment["body"]}
    ]
    assert issues[1]["author"] == {"login": "owner", "type": "User", "association": "OWNER"}
    second_page = json.loads(mock.requests[2].content)
    assert second_page["variables"]["cursor"] == "c1"


def test_an_issue_with_more_comments_than_one_page_reads_them_all(github):
    app, mock, _ = github
    mock.graphql.append({"data": {"repository": {"issue": _issue(5, more=True)}}})
    rows = [
        {"id": n, "user": {"login": "o", "type": "User"}, "created_at": "t", "body": "b"}
        for n in range(3)
    ]
    mock.routes[("GET", f"/repos/{REPO}/issues/5/comments")] = httpx.Response(200, json=rows)
    assert [c["id"] for c in app.issue(REPO, 5)["comments"]] == [0, 1, 2]


def test_one_issue_names_the_pull_requests_that_close_it_in_its_own_repository(github):
    app, mock, _ = github
    node = _issue(5) | {
        "closedByPullRequestsReferences": {
            "nodes": [
                {"number": 9, "repository": {"nameWithOwner": REPO}},
                {"number": 3, "repository": {"nameWithOwner": REPO.upper()}},
                {"number": 7, "repository": {"nameWithOwner": "someone/fork"}},
            ]
        }
    }
    mock.graphql.append({"data": {"repository": {"issue": node}}})
    assert app.issue(REPO, 5)["closedBy"] == [3, 9]
    query = json.loads(mock.requests[-1].content)["query"]
    assert "closedByPullRequestsReferences" in query and "includeClosedPrs: true" in query


def test_a_scan_does_not_ask_who_closes_each_issue(github):
    app, mock, _ = github
    mock.graphql += [_page("issues", [_issue(1)]), _page("issues", [])]
    app.issues(REPO)
    for request in mock.requests:
        if request.url.path == "/graphql":
            assert "closedByPullRequestsReferences" not in json.loads(request.content)["query"]


def test_issues_since_reads_one_page_when_unchanged_and_merges_in_cache(github):
    """#6096: on an unchanged repository, a second cached_issues after graphqlSeconds makes one
    GraphQL request with filterBy.since instead of paging every open and closed issue."""
    from datetime import UTC, datetime, timedelta

    from botcore_factory.gateway.cache import CachedGitHub

    app, mock, _ = github
    # Cold full scan: 2 OPEN pages + 1 CLOSED page = 3 GraphQL requests.
    mock.graphql += [
        _page("issues", [_issue(102)], next_page=True),
        _page("issues", [_issue(101)]),
        _page("issues", [_issue(90, state="CLOSED")]),
        # Partial refresh after window: 1 empty GraphQL page.
        _page("issues", []),
    ]
    mono = [1000.0]
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]
    cached = CachedGitHub(app, 15, lambda: mono[0], wall_clock=lambda: wall[0])

    first = cached.cached_issues(REPO)
    assert [i["number"] for i in first] == [90, 101, 102]
    gql_after_cold = [r for r in mock.requests if r.url.path == "/graphql"]
    assert len(gql_after_cold) == 3

    mono[0] += 20.0
    wall[0] += timedelta(seconds=20)
    second = cached.cached_issues(REPO)
    assert second == first
    gql_after_refresh = [r for r in mock.requests if r.url.path == "/graphql"]
    assert len(gql_after_refresh) == 4  # Exactly 1 GraphQL request for the partial read.
    partial_req = json.loads(gql_after_refresh[-1].content)
    assert "filterBy: {since: $since}" in partial_req["query"]
    assert "direction: ASC" in partial_req["query"]
    assert "states:" not in partial_req["query"]
    assert "closedByPullRequestsReferences" not in partial_req["query"]
    assert partial_req["variables"]["since"] == "2030-02-03T09:59:30Z"


def test_issues_since_paginates_and_keeps_later_occurrence_across_pages(github):
    app, mock, _ = github
    older = _issue(101)
    newer = _issue(101, state="CLOSED")
    mock.graphql += [
        {
            "data": {
                "repository": {
                    "issues": {
                        "pageInfo": {"hasNextPage": True, "endCursor": "c1"},
                        "nodes": [older, _issue(102)],
                    }
                }
            }
        },
        {
            "data": {
                "repository": {
                    "issues": {
                        "pageInfo": {"hasNextPage": False, "endCursor": "c2"},
                        "nodes": [newer],
                    }
                }
            }
        },
    ]
    rows = {i["number"]: i for i in app.issues_since(REPO, "2030-02-03T09:59:30Z")}
    assert set(rows) == {101, 102}
    assert rows[101]["state"] == "closed"
    gql_reqs = [json.loads(r.content) for r in mock.requests if r.url.path == "/graphql"]
    assert gql_reqs[0]["variables"]["cursor"] is None
    assert gql_reqs[1]["variables"]["cursor"] == "c1"


@pytest.mark.parametrize(
    "bad_pages",
    [
        # hasNextPage true with missing endCursor.
        [
            {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": True, "endCursor": None},
                            "nodes": [_issue(101)],
                        }
                    }
                }
            }
        ],
        # Repeated cursor would loop forever.
        [
            {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": True, "endCursor": "same"},
                            "nodes": [_issue(101)],
                        }
                    }
                }
            },
            {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": True, "endCursor": "same"},
                            "nodes": [_issue(102)],
                        }
                    }
                }
            },
        ],
        # Partial GraphQL null node.
        [
            {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": [_issue(101), None],
                        }
                    }
                }
            }
        ],
        # Non-boolean hasNextPage.
        [
            {
                "data": {
                    "repository": {
                        "issues": {
                            "pageInfo": {"hasNextPage": None, "endCursor": None},
                            "nodes": [],
                        }
                    }
                }
            }
        ],
    ],
)
def test_issues_since_refuses_incomplete_pages_so_cache_falls_back(github, bad_pages):
    from datetime import UTC, datetime, timedelta

    from botcore_factory.gateway.cache import CachedGitHub

    app, mock, _ = github
    # Cold full scan (1 open page + 1 closed page), then bad partial pages, then fallback full scan.
    mock.graphql += [
        _page("issues", [_issue(101)]),
        _page("issues", []),
        *bad_pages,
        _page("issues", [_issue(101), _issue(102)]),
        _page("issues", []),
    ]
    mono = [1000.0]
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]
    cached = CachedGitHub(app, 15, lambda: mono[0], wall_clock=lambda: wall[0])
    assert [i["number"] for i in cached.cached_issues(REPO)] == [101]
    mono[0] += 20.0
    wall[0] += timedelta(seconds=20)
    assert [i["number"] for i in cached.cached_issues(REPO)] == [101, 102]


def test_one_issue_carries_its_type_parent_and_sub_issues(github):
    app, mock, _ = github
    node = _issue(5) | {
        "issueType": {"name": "Task"},
        "parent": {"number": 2, "repository": {"nameWithOwner": REPO.upper()}},
        "subIssuesSummary": {"total": 3},
    }
    mock.graphql += [
        {"data": {"repository": {"issue": node}}},
        {"data": {"repository": {"issue": _issue(6) | {"issueType": None, "parent": None}}}},
        {
            "data": {
                "repository": {
                    "issue": _issue(7)
                    | {"parent": {"number": 4, "repository": {"nameWithOwner": "acme/other"}}}
                }
            }
        },
    ]
    one = app.issue(REPO, 5)
    assert (one["type"], one["parent"], one["subIssues"]) == ("Task", 2, 3)
    query = json.loads(mock.requests[-1].content)["query"]
    assert "issueType { name }" in query and "subIssuesSummary { total }" in query
    assert (app.issue(REPO, 6)["type"], app.issue(REPO, 6 + 1)["parent"]) == (None, "acme/other#4")


def test_a_scan_does_not_ask_for_types_or_parents(github):
    app, mock, _ = github
    mock.graphql += [_page("issues", [_issue(1)]), _page("issues", [])]
    app.issues(REPO)
    for request in mock.requests:
        if request.url.path == "/graphql":
            query = json.loads(request.content)["query"]
            assert "issueType" not in query and "parent {" not in query


def test_issue_types_are_the_repository_s_by_name(github):
    app, mock, _ = github
    types = {
        "nodes": [
            {"name": "Bug", "isEnabled": True},
            {"name": "Epic", "isEnabled": True},
            {"name": "Story", "isEnabled": False},  # Disabled: GitHub refuses it.
            None,
        ]
    }
    mock.graphql.append({"data": {"repository": {"issueTypes": types}}})
    assert app.issue_types(REPO) == ["Bug", "Epic"]
    assert (
        "issueTypes(first: 100) { nodes { name isEnabled } }"
        in json.loads(mock.requests[-1].content)["query"]
    )


def test_a_type_is_written_by_name_and_cleared_with_null(github):
    app, mock, _ = github
    mock.routes[("POST", f"/repos/{REPO}/issues")] = httpx.Response(201, json={"number": 8})
    mock.routes[("PATCH", f"/repos/{REPO}/issues/8")] = httpx.Response(200, json={})
    assert app.create_issue(REPO, "T", "B", ["x"], "Epic") == 8
    assert json.loads(mock.requests[-1].content) == {
        "title": "T",
        "body": "B",
        "labels": ["x"],
        "type": "Epic",
    }
    app.create_issue(REPO, "T", "B", [])
    assert "type" not in json.loads(mock.requests[-1].content)
    app.set_issue_type(REPO, 8, None)
    assert json.loads(mock.requests[-1].content) == {"type": None}


def test_a_filed_issue_is_attached_without_reading_its_id_again(github):
    """#5373: the create's reply carries the database id, so the attach saves a GET."""
    app, mock, _ = github
    mock.routes[("POST", f"/repos/{REPO}/issues")] = httpx.Response(
        201, json={"number": 12, "id": 900012}
    )
    mock.routes[("POST", f"/repos/{REPO}/issues/2/sub_issues")] = httpx.Response(201, json={})
    assert app.create_issue(REPO, "T", "B", []) == 12
    app.add_sub_issue(REPO, 2, 12)
    attach = mock.requests[-1]
    assert (attach.method, attach.url.path) == ("POST", f"/repos/{REPO}/issues/2/sub_issues")
    assert json.loads(attach.content) == {"sub_issue_id": 900012, "replace_parent": True}
    assert not any(r.method == "GET" and r.url.path.endswith("/issues/12") for r in mock.requests)


def test_sub_issues_are_attached_and_detached_by_the_child_s_id(github):
    app, mock, _ = github
    mock.routes[("GET", f"/repos/{REPO}/issues/9")] = httpx.Response(
        200, json={"id": 900009, "number": 9}
    )
    mock.routes[("POST", f"/repos/{REPO}/issues/2/sub_issues")] = httpx.Response(201, json={})
    mock.routes[("DELETE", f"/repos/{REPO}/issues/2/sub_issue")] = httpx.Response(200, json={})
    app.add_sub_issue(REPO, 2, 9)
    assert json.loads(mock.requests[-1].content) == {"sub_issue_id": 900009, "replace_parent": True}
    app.remove_sub_issue(REPO, 2, 9)
    removed = mock.requests[-1]
    assert removed.method == "DELETE" and json.loads(removed.content) == {"sub_issue_id": 900009}
    mock.routes[("POST", f"/repos/{REPO}/issues/2/sub_issues")] = httpx.Response(
        422, json={"message": "Parent cannot have more than 100 sub-issues"}
    )
    with pytest.raises(GitHubRefused, match="100 sub-issues"):
        app.add_sub_issue(REPO, 2, 9)


def test_a_number_that_is_not_an_issue_is_none(github):
    app, mock, _ = github
    mock.graphql.append(
        {"data": {"repository": {"issue": None}}, "errors": [{"type": "NOT_FOUND", "message": "x"}]}
    )
    assert app.issue(REPO, 41) is None


def test_an_unresolved_repository_is_a_refused_read_not_a_missing_issue(github):
    """A repository GraphQL did not resolve may come back: never read it as an issue that
    does not exist, which drops a hand-off for good (#4166)."""
    app, mock, _ = github
    mock.graphql.append(
        {"data": {"repository": None}, "errors": [{"type": "NOT_FOUND", "message": "x"}]}
    )
    with pytest.raises(GitHubRefused, match="did not resolve the repository"):
        app.issue(REPO, 41)


def _pull(number, **fields):
    return {
        "number": number,
        "state": "OPEN",
        "title": "T",
        "body": "B",
        "headRefName": "fix/x",
        "headRefOid": "a" * 40,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "mergedAt": None,
        "author": {"__typename": "Bot", "login": "example-factory"},
        "autoMergeRequest": None,
        "isCrossRepository": False,
        "labels": {"nodes": [{"name": "p1"}]},
        "closingIssuesReferences": {"nodes": [{"number": 101}]},
        **fields,
    }


def test_pull_requests_take_the_fake_s_shape(github):
    app, mock, _ = github
    mock.graphql += [
        _page("pullRequests", [_pull(46, mergeStateStatus="BLOCKED", autoMergeRequest={})]),
        _page(
            "pullRequests",
            [_pull(45, state="MERGED", mergedAt="2030-02-03T09:50:00Z", headRefName="revert-41-x")],
        ),
    ]
    merged, blocked = app.pulls(REPO)
    assert blocked["mergeable"] == "BLOCKED" and blocked["autoMerge"] is True
    assert blocked["author"] == BOT and blocked["closes"] == [101] and blocked["branch"] == "fix/x"
    assert merged["state"] == "merged" and merged["revertOf"] == 41
    assert blocked["labels"] == ["p1"]


def test_pull_closing_references_classify_foreign_null_and_truncated(github):
    """#4682: raw GraphQL closingIssuesReferences separates same-repo vs cross-repo refs,
    handles nullable private-issue nodes without crashing, and flags hasNextPage truncation."""
    app, mock, _ = github
    mock.graphql += [
        {
            "data": {
                "repository": {
                    "pullRequest": _pull(
                        77,
                        closingIssuesReferences={
                            "pageInfo": {"hasNextPage": True},
                            "nodes": [
                                {"number": 101, "repository": {"nameWithOwner": REPO.upper()}},
                                {"number": 101, "repository": {"nameWithOwner": "other/repo"}},
                                None,
                            ],
                        },
                    )
                }
            }
        }
    ]
    pr = app.pull(REPO, 77)
    assert pr is not None
    assert pr["closes"] == [101]
    assert pr["foreignCloses"] == ["other/repo#101", "<unreadable>"]
    assert pr["closesTruncated"] is True


def test_a_fork_s_branch_matches_no_branch_and_reverts_only_the_bot_s(github):
    app, mock, _ = github
    owner = {"__typename": "User", "login": "someone"}
    mock.graphql += [
        _page(
            "pullRequests",
            [
                _pull(50, isCrossRepository=True, headRefName="revert-41-x"),
                _pull(51, headRefName="revert-42-x", author=owner),
            ],
        ),
        _page("pullRequests", []),
    ]
    fork, human = app.pulls(REPO)
    assert fork["branch"] == "fork:revert-41-x" and "revertOf" not in fork
    assert "revertOf" not in human


def test_a_branch_s_pull_requests_are_read_by_branch_across_every_page(github):
    """#4626: a branch's closed pull requests are found however old, never a fork's."""
    app, mock, _ = github
    mock.graphql += [
        _page("pullRequests", [_pull(3687, state="CLOSED", headRefName="fleet/1747")], True),
        _page(
            "pullRequests",
            [_pull(3700, headRefName="fleet/1747", isCrossRepository=True)],
        ),
    ]
    (closed,) = app.branch_pulls(REPO, "fleet/1747")
    assert (closed["number"], closed["state"], closed["branch"]) == (3687, "closed", "fleet/1747")
    asked = [json.loads(r.content) for r in mock.requests if r.url.path == "/graphql"]
    assert [a["variables"]["branch"] for a in asked] == ["fleet/1747", "fleet/1747"]
    assert asked[1]["variables"]["cursor"] == "c1"
    assert "headRefName: $branch" in asked[0]["query"]


def test_a_refused_installation_token_is_the_operator_s_to_fix(github):
    app, mock, _ = github

    def refuse(request):
        return httpx.Response(401, json={"message": "A JSON web token could not be decoded"})

    original = mock.__call__
    mock.routes[("GET", f"/repos/{REPO}/labels")] = httpx.Response(200, json=[])
    app._http._transport = httpx.MockTransport(
        lambda request: (
            refuse(request) if request.url.path.endswith("/access_tokens") else original(request)
        )
    )
    with pytest.raises(GitHubRefused) as refused:
        app.repo_labels(REPO)
    assert refused.value.status == 401 and "token" in refused.value.message


@pytest.mark.parametrize("ref", ["refs/heads/a/../../x", "refs/heads//x", "refs/heads/."])
def test_a_ref_that_would_climb_out_of_the_repository_is_never_requested(github, ref):
    app, mock, _ = github
    with pytest.raises(GitHubRefused):
        app.ref(REPO, ref)
    assert not [r for r in mock.requests if "/git/ref/" in r.url.path]


def test_a_ref_is_requested_percent_encoded(github):
    app, mock, _ = github
    app.ref(REPO, "refs/heads/fix/a+b")
    assert mock.requests[-1].url.raw_path.endswith(b"/git/ref/heads/fix/a%2Bb")


def test_auto_merge_refusals_say_what_github_meant(github):
    app, mock, _ = github
    mock.routes[("GET", f"/repos/{REPO}/pulls/46")] = httpx.Response(200, json={"node_id": "PR_1"})
    mock.graphql.append(
        {"data": None, "errors": [{"message": "Pull request Pull request is in clean status"}]}
    )
    with pytest.raises(AlreadyMergeable):
        app.enable_auto_merge(REPO, 46, "a" * 40, "merge")
    refusal = {"data": None, "errors": [{"message": "Expected head oid did not match"}]}
    mock.graphql += [refusal, {"data": {"repository": {"pullRequest": _pull(46)}}}]
    with pytest.raises(GitHubRefused):  # The head is still "a" * 40: not a move.
        app.enable_auto_merge(REPO, 46, "a" * 40, "merge")
    mock.graphql += [
        refusal,
        {"data": {"repository": {"pullRequest": _pull(46, headRefOid="b" * 40)}}},
    ]
    with pytest.raises(HeadMoved) as moved:
        app.enable_auto_merge(REPO, 46, "a" * 40, "merge")
    assert moved.value.head == "b" * 40


def test_an_upload_does_not_wait_for_a_mirror_s_first_fetch(remote):
    app, _, _, _ = remote
    import time as clock

    with pytest.raises(GitHubUnavailable, match="startup"):
        app.fetch_main(REPO, clock.monotonic() + 300)


def test_a_stale_head_a_disallowed_method_and_a_clean_merge(github):
    app, mock, _ = github
    url = ("PUT", f"/repos/{REPO}/pulls/46/merge")
    mock.routes[url] = httpx.Response(409, json={"message": "Head branch was modified"})
    mock.graphql.append({"data": {"repository": {"pullRequest": _pull(46, headRefOid="b" * 40)}}})
    with pytest.raises(HeadMoved) as moved:
        app.merge_pull(REPO, 46, "a" * 40, "merge")
    assert moved.value.head == "b" * 40
    mock.routes[url] = httpx.Response(405, json={"message": "Merge commits are not allowed"})
    with pytest.raises(MergeMethodNotAllowed):
        app.merge_pull(REPO, 46, "a" * 40, "merge")
    mock.routes[url] = httpx.Response(405, json={"message": "Pull Request is not mergeable"})
    with pytest.raises(GitHubRefused):
        app.merge_pull(REPO, 46, "a" * 40, "merge")
    mock.routes[url] = lambda request: httpx.Response(200, json={"merged": True})
    mock.routes[("GET", f"/repos/{REPO}/pulls/46/commits")] = httpx.Response(200, json=COMMITS)
    mock.graphql.append(
        {"data": {"repository": {"pullRequest": _pull(46, mergedAt="2030-02-03T10:00:00Z")}}}
    )
    assert app.merge_pull(REPO, 46, "a" * 40, "squash") == "2030-02-03T10:00:00Z"
    assert json.loads(mock.requests[-2].content) == {
        "sha": "a" * 40,
        "merge_method": "squash",
        "commit_message": SQUASH_BODY,
    }


def test_auto_merge_is_bound_to_the_head_and_method(github):
    app, mock, _ = github
    mock.routes[("GET", f"/repos/{REPO}/pulls/46")] = httpx.Response(200, json={"node_id": "PR_1"})
    mock.routes[("GET", f"/repos/{REPO}/pulls/46/commits")] = httpx.Response(200, json=COMMITS)
    mock.graphql.append({"data": {"enablePullRequestAutoMerge": {"clientMutationId": None}}})
    app.enable_auto_merge(REPO, 46, "a" * 40, "squash")
    sent = json.loads(mock.requests[-1].content)["variables"]
    assert sent == {"id": "PR_1", "method": "SQUASH", "head": "a" * 40, "body": SQUASH_BODY}
    mock.graphql.append({"data": {"enablePullRequestAutoMerge": {"clientMutationId": None}}})
    app.enable_auto_merge(REPO, 46, "a" * 40, "merge")
    sent = json.loads(mock.requests[-1].content)["variables"]
    assert sent == {"id": "PR_1", "method": "MERGE", "head": "a" * 40}
    mock.graphql.append(
        {"data": None, "errors": [{"message": "Merge method squash merging is not allowed"}]}
    )
    with pytest.raises(MergeMethodNotAllowed):
        app.enable_auto_merge(REPO, 46, "a" * 40, "squash")


@pytest.mark.parametrize(
    "response,sent",
    [
        (httpx.Response(502, json={"message": "Bad gateway"}), True),
        (httpx.Response(429, json={"message": "Too many"}), False),
        (
            httpx.Response(
                403,
                json={"message": "API rate limit exceeded"},
                headers={"x-ratelimit-remaining": "0"},
            ),
            False,
        ),
        (httpx.Response(403, json={"message": "You have exceeded a secondary rate limit"}), False),
    ],
)
def test_outages_and_rate_limits_may_be_retried(github, response, sent):
    """A rate limit is GitHub refusing the call unread (sent False); a 5xx may follow a write."""
    app, mock, _ = github
    mock.routes[("GET", f"/repos/{REPO}/labels")] = response
    with pytest.raises(GitHubUnavailable) as outage:
        app.repo_labels(REPO)
    assert outage.value.sent is sent


@pytest.mark.parametrize(
    "error,sent",
    [(httpx.ConnectError, False), (httpx.ConnectTimeout, False), (httpx.ReadTimeout, True)],
)
def test_a_connection_that_never_opened_sent_nothing(github, error, sent):
    app, mock, _ = github

    def fail(request):
        raise error("no answer", request=request)

    mock.routes[("POST", f"/repos/{REPO}/issues")] = fail
    with pytest.raises(GitHubUnavailable) as outage:
        app.create_issue(REPO, "T", "B", [])
    assert outage.value.sent is sent


def test_a_dropped_connection_may_be_retried_and_a_refusal_may_not(github):
    app, mock, _ = github

    def drop(request):
        raise httpx.ConnectError("refused", request=request)

    mock.routes[("GET", f"/repos/{REPO}/labels")] = drop
    with pytest.raises(GitHubUnavailable):
        app.repo_labels(REPO)
    mock.routes[("PUT", f"/repos/{REPO}/issues/5/labels")] = httpx.Response(
        403, json={"message": "Resource not accessible by integration"}
    )
    with pytest.raises(GitHubRefused) as refused:
        app.set_labels(REPO, 5, ["x"])
    assert refused.value.status == 403 and "integration" in refused.value.message


def test_check_runs_oldest_first_named_by_their_app(github):
    app, mock, _ = github
    runs = [
        {
            "id": 2,
            "name": "ci-ok",
            "status": "completed",
            "conclusion": "success",
            "started_at": "2030-02-03T09:40:00Z",
            "app": {"slug": "github-actions"},
        },
        {
            "id": 1,
            "name": "factory/verification",
            "status": "queued",
            "conclusion": None,
            "started_at": "2030-02-03T09:30:00Z",
            "app": {"slug": "example-factory"},
        },
    ]
    path = f"/repos/{REPO}/commits/{'a' * 40}/check-runs"
    mock.routes[("GET", path)] = httpx.Response(200, json={"total_count": 2, "check_runs": runs})
    first, second = app.check_runs(REPO, "a" * 40)
    assert first["app"] == BOT and first["runner"] is None and first["queuedAt"]
    assert second["name"] == "ci-ok" and second["app"] == "github-actions[bot]"


def test_the_comment_feed_tells_pull_requests_from_issues(github):
    app, mock, _ = github
    row = {
        "id": 9,
        "user": {"login": "owner", "type": "User"},
        "created_at": "2030-02-03T09:55:00Z",
        "body": "Looks good",
        "author_association": "OWNER",
        "issue_url": f"https://api.github.com/repos/{REPO}/issues/46",
        "html_url": f"https://github.com/{REPO}/pull/46#issuecomment-9",
    }
    mock.routes[("GET", f"/repos/{REPO}/issues/comments")] = httpx.Response(200, json=[row])
    (comment,) = app.comment_feed(REPO)
    assert comment["target"] == "pr#46" and comment["by"] == "owner"
    assert comment["association"] == "OWNER"


def test_a_missing_variable_is_created_and_a_present_one_updated(github):
    app, mock, _ = github
    mock.routes[("POST", f"/repos/{REPO}/actions/variables")] = httpx.Response(201)
    app.set_variable(REPO, "FACTORY_LANE_HOST", "random")
    methods = [(r.method, r.url.path) for r in mock.requests[1:]]
    assert methods == [
        ("PATCH", f"/repos/{REPO}/actions/variables/FACTORY_LANE_HOST"),
        ("POST", f"/repos/{REPO}/actions/variables"),
    ]
    path = f"/repos/{REPO}/actions/variables/FACTORY_LANE_HOST"
    mock.routes[("PATCH", path)] = httpx.Response(204)
    app.set_variable(REPO, "FACTORY_LANE_HOST", "random")
    assert (mock.requests[-1].method, mock.requests[-1].url.path) == ("PATCH", path)


def test_a_ref_github_lacks_is_none(github):
    app, mock, _ = github
    assert app.ref(REPO, "refs/heads/nope") is None
    mock.routes[("GET", f"/repos/{REPO}/git/ref/heads/main")] = httpx.Response(
        200, json={"object": {"sha": "c" * 40}}
    )
    assert app.ref(REPO, "refs/heads/main") == "c" * 40


# ── pushes, against a local bare remote ─────────────────────────────────────


def git(directory: Path, *arguments: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Owner",
        "GIT_AUTHOR_EMAIL": OWNER,
        "GIT_COMMITTER_NAME": "Owner",
        "GIT_COMMITTER_EMAIL": OWNER,
        "GIT_CONFIG_NOSYSTEM": "1",
        "HOME": str(directory),
    }
    return subprocess.run(
        ["git", *arguments], cwd=directory, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def remote(github, tmp_path):
    """A bare remote at <remotes>/<repo>.git with main at one commit, and the App pointed at it."""
    app, mock, _ = github
    remotes = tmp_path / "remotes"
    bare = remotes / f"{REPO}.git"
    bare.mkdir(parents=True)
    git(bare, "init", "--bare", "--quiet", "--initial-branch=main")
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "--quiet", "--initial-branch=main")
    (work / "a.txt").write_text("a")
    git(work, "add", ".")
    git(work, "commit", "--quiet", "-m", "a")
    git(work, "push", "--quiet", str(bare), "main")
    app._git_url = remotes.as_uri()
    return app, mock, bare, work


def _commit_into_mirror(app: GitHubApp, work: Path, name: str) -> str:
    (work / name).write_text(name)
    git(work, "add", ".")
    git(work, "commit", "--quiet", "-m", name)
    head = git(work, "rev-parse", "HEAD")
    mirror = ensure_mirror(app.data_dir, REPO)
    git(work, "push", "--quiet", str(mirror), f"HEAD:refs/uploads/u/{name}")
    return head


def test_a_push_lands_only_where_the_ref_still_is_what_was_read(remote):
    app, mock, bare, work = remote
    head = _commit_into_mirror(app, work, "b.txt")
    app.update_ref(REPO, "refs/heads/fix/x", head, None)
    assert git(bare, "rev-parse", "refs/heads/fix/x") == head
    newer = _commit_into_mirror(app, work, "c.txt")
    mock.routes[("GET", f"/repos/{REPO}/git/ref/heads/fix/x")] = httpx.Response(
        200, json={"object": {"sha": head}}
    )
    with pytest.raises(HeadMoved) as moved:
        app.update_ref(REPO, "refs/heads/fix/x", newer, None)  # Read as absent; it exists.
    assert moved.value.head == head
    app.update_ref(REPO, "refs/heads/fix/x", newer, head)
    assert git(bare, "rev-parse", "refs/heads/fix/x") == newer


def test_a_push_github_rejects_atomically_is_head_moved(remote, monkeypatch):
    app, mock, _, work = remote
    head = _commit_into_mirror(app, work, "g.txt")
    from botcore_factory.gateway import uploads

    def rejected(*arguments, **kwargs):
        raise uploads.GitError(
            "error: failed to push some refs",
            f"!\t{head}:refs/heads/fix/x\t[remote rejected] (incorrect old value provided)",
        )

    monkeypatch.setattr(uploads, "git", rejected)
    mock.routes[("GET", f"/repos/{REPO}/git/ref/heads/fix/x")] = httpx.Response(
        200, json={"object": {"sha": "e" * 40}}
    )
    with pytest.raises(HeadMoved) as moved:
        app.update_ref(REPO, "refs/heads/fix/x", head, None)
    assert moved.value.head == "e" * 40


def test_the_token_reaches_git_by_environment_never_argv(remote, monkeypatch):
    app, _, _, work = remote
    head = _commit_into_mirror(app, work, "d.txt")
    seen = []
    real = subprocess.Popen

    def spy(arguments, *rest, **kwargs):
        seen.append((list(arguments), kwargs.get("env") or {}))
        return real(arguments, *rest, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", spy)
    app.update_ref(REPO, "refs/queue/fix-x", head, None)
    arguments, env = seen[-1]
    assert not any("ghs_" in argument for argument in arguments)
    assert env["GIT_CONFIG_VALUE_0"].startswith("Authorization: Basic ")


def test_the_mirror_s_main_follows_github(remote):
    app, _, bare, work = remote
    (work / "e.txt").write_text("e")
    git(work, "add", ".")
    git(work, "commit", "--quiet", "-m", "e")
    git(work, "push", "--quiet", str(bare), "main")
    app.fetch_main(REPO)
    mirror = mirror_path(app.data_dir, REPO)
    assert git(mirror, "rev-parse", "refs/heads/main") == git(work, "rev-parse", "HEAD")


def test_an_unreachable_remote_is_an_outage(github, tmp_path):
    app, _, _ = github
    app._git_url = (tmp_path / "missing").as_uri()
    with pytest.raises((GitHubUnavailable, GitHubRefused)):
        app.fetch_main(REPO)


# ── the key and serve ───────────────────────────────────────────────────────


# What a shared key's refusal names: the mode on POSIX, the extra grant on Windows.
REFUSED = "grants another principal" if os.name == "nt" else "chmod 600"


def share(key: Path, *, shared: bool) -> None:
    """Make the key readable by others, or private to this user, natively on each platform."""
    if os.name != "nt":
        key.chmod(0o644 if shared else 0o600)
        return
    # Windows judges the ACL, not the mode bits: Everyone (S-1-1-0) may read, or only this
    # user, SYSTEM and Administrators may.
    grants = ["/grant", "*S-1-1-0:R"] if shared else ["/remove:g", "*S-1-1-0"]
    subprocess.run(["icacls", str(key), "/inheritance:r", *grants], check=True, capture_output=True)
    if not shared:
        user = (
            subprocess.run(
                ["whoami", "/user", "/fo", "csv", "/nh"], check=True, capture_output=True, text=True
            )
            .stdout.strip()
            .split(",")[-1]
            .strip('"')
        )
        grants = [f"*{sid}:F" for sid in (user, "S-1-5-18", "S-1-5-32-544")]
        subprocess.run(["icacls", str(key), "/grant:r", *grants], check=True, capture_output=True)


def test_a_key_others_can_read_is_refused(tmp_path, key_pair):
    key = tmp_path / "app.pem"
    key.write_text(key_pair[0])
    share(key, shared=False)
    share(key, shared=True)
    with pytest.raises(ValueError, match=REFUSED):
        read_private_key(key)
    share(key, shared=False)
    assert read_private_key(key).startswith("-----BEGIN")


def test_serve_needs_the_app_in_the_config_and_one_github(tmp_path, key_pair):
    config = tmp_path / "gateway.json"
    base_config = {"bot": BOT, "owner": "o", "ownerEmails": [OWNER], "repositories": [REPO]}
    config.write_text(json.dumps(base_config))
    key = tmp_path / "app.pem"
    key.write_text(key_pair[0])
    share(key, shared=False)
    fake = tmp_path / "github.json"
    fake.write_text(json.dumps({"repo": REPO}))
    runner = CliRunner()
    base = ["serve", "--data", str(tmp_path / "d"), "--config", str(config), "--address", "x"]
    no_app = runner.invoke(admin_cli, [*base, "--app-key", str(key)])
    assert no_app.exit_code == 2 and "githubApp" in no_app.output
    both = runner.invoke(admin_cli, [*base, "--app-key", str(key), "--fake-github", str(fake)])
    assert both.exit_code == 2 and "not both" in both.output
    config.write_text(json.dumps({**base_config, "githubApp": {"appId": 5, "installationId": 7}}))
    share(key, shared=True)
    shared = runner.invoke(admin_cli, [*base, "--app-key", str(key)])
    assert shared.exit_code == 2 and REFUSED in shared.output


def test_a_pull_request_says_whether_its_base_has_a_merge_queue(github):
    app, mock, _ = github
    entry = {"state": "AWAITING_CHECKS", "position": 2}
    mock.graphql += [
        {"data": {"repository": {"pullRequest": _pull(46)}}},
        {"data": {"repository": {"pullRequest": _pull(46, isMergeQueueEnabled=True)}}},
        {
            "data": {
                "repository": {
                    "pullRequest": _pull(
                        46, isMergeQueueEnabled=True, isInMergeQueue=True, mergeQueueEntry=entry
                    )
                }
            }
        },
    ]
    assert "mergeQueue" not in app.pull(REPO, 46)
    assert app.pull(REPO, 46)["mergeQueue"] == {"required": True, "queued": False}
    assert app.pull(REPO, 46)["mergeQueue"] == {
        "required": True,
        "queued": True,
        "state": "AWAITING_CHECKS",
        "position": 2,
    }
    query = json.loads(mock.requests[-1].content)["query"]
    assert (
        "isMergeQueueEnabled isInMergeQueue mergeQueueEntry { state position headCommit { oid } }"
        in query
    )
    assert "REMOVED_FROM_MERGE_QUEUE_EVENT" in query
    gone = {"nodes": [{"createdAt": "2030-02-03T10:01:00Z", "reason": "failed_checks"}]}
    mock.graphql.append(
        {
            "data": {
                "repository": {
                    "pullRequest": _pull(46, isMergeQueueEnabled=True, timelineItems=gone)
                }
            }
        }
    )
    assert app.pull(REPO, 46)["mergeQueue"] == {
        "required": True,
        "queued": False,
        "removed": {"at": "2030-02-03T10:01:00Z", "reason": "failed_checks"},
    }


def test_a_pull_request_is_enqueued_and_dequeued_bound_to_its_head(github):
    app, mock, _ = github
    mock.routes[("GET", f"/repos/{REPO}/pulls/46")] = httpx.Response(200, json={"node_id": "PR_1"})
    entry = {"state": "QUEUED", "position": 1}
    mock.graphql.append({"data": {"enqueuePullRequest": {"mergeQueueEntry": entry}}})
    assert app.enqueue_pull(REPO, 46, "a" * 40) == entry
    sent = json.loads(mock.requests[-1].content)
    assert sent["variables"] == {"id": "PR_1", "head": "a" * 40}
    assert (
        "enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head})" in (sent["query"])
    )
    # An answer with no entry is a refusal, whatever kind GraphQL files its error under.
    missing = {"data": {"enqueuePullRequest": None}, "errors": [{"type": "NOT_FOUND"}]}
    mock.graphql += [missing, {"data": {"repository": {"pullRequest": _pull(46)}}}]
    with pytest.raises(GitHubRefused, match="no merge queue entry"):
        app.enqueue_pull(REPO, 46, "a" * 40)
    refusal = {"data": None, "errors": [{"message": "Head sha did not match"}]}
    mock.graphql += [refusal, {"data": {"repository": {"pullRequest": _pull(46)}}}]
    with pytest.raises(GitHubRefused):  # The head is still "a" * 40: not a move.
        app.enqueue_pull(REPO, 46, "a" * 40)
    mock.graphql += [
        refusal,
        {"data": {"repository": {"pullRequest": _pull(46, headRefOid="b" * 40)}}},
    ]
    with pytest.raises(HeadMoved) as moved:
        app.enqueue_pull(REPO, 46, "a" * 40)
    assert moved.value.head == "b" * 40
    mock.graphql.append({"data": {"dequeuePullRequest": {"clientMutationId": None}}})
    app.dequeue_pull(REPO, 46)
    sent = json.loads(mock.requests[-1].content)
    assert sent["variables"] == {"id": "PR_1"}
    assert "dequeuePullRequest(input: {id: $id})" in sent["query"]
    mock.graphql.append({"data": {"dequeuePullRequest": None}, "errors": [{"type": "NOT_FOUND"}]})
    with pytest.raises(GitHubRefused, match="did not take #46 out"):
        app.dequeue_pull(REPO, 46)


def test_rate_limit_reads_rest_and_graphql_from_one_call(github):
    app, mock, _ = github
    mock.routes[("GET", "/rate_limit")] = httpx.Response(
        200,
        json={
            "resources": {
                "core": {"limit": 5000, "remaining": 4910, "reset": 1_900_003_600},
                "graphql": {"limit": 5000, "remaining": 4725, "reset": 1_900_004_200},
            }
        },
    )
    limit = app.rate_limit()
    assert limit == {
        "remaining": 4910,
        "limit": 5000,
        "resetAt": "2030-03-17T18:46:40Z",
        "graphql": {
            "remaining": 4725,
            "limit": 5000,
            "resetAt": "2030-03-17T18:56:40Z",
        },
    }
    assert [r.url.path for r in mock.requests if r.url.path == "/rate_limit"] == ["/rate_limit"]
    # A response without resources.graphql, or with a null/partial/bool one, degrades cleanly.
    for extra in (
        {},
        {"graphql": None},
        {"graphql": {"remaining": 4700, "limit": 5000, "reset": None}},
        {"graphql": {"limit": 5000}},
        {"graphql": {"remaining": True, "limit": 5000, "reset": 1_900_004_200}},
    ):
        resources = {"core": {"limit": 5000, "remaining": 4900, "reset": 1_900_003_600}, **extra}
        mock.routes[("GET", "/rate_limit")] = httpx.Response(200, json={"resources": resources})
        rest_only = app.rate_limit()
        assert rest_only == {"remaining": 4900, "limit": 5000, "resetAt": "2030-03-17T18:46:40Z"}
        assert "graphql" not in rest_only
    # A missing or malformed core resource raises GitHubUnavailable instead of KeyError.
    for malformed in ({}, {"resources": {}}, {"resources": {"core": {"remaining": True}}}):
        mock.routes[("GET", "/rate_limit")] = httpx.Response(200, json=malformed)
        with pytest.raises(GitHubUnavailable, match="malformed"):
            app.rate_limit()


def test_ages_reports_key_mtime_and_token_remaining_through_gateway_status(key_pair, tmp_path):
    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.service import Gateway
    from botcore_factory.gateway.state import GatewayState

    mock = MockGitHub()
    clock = Clock()
    # Without key_mtime, appKey is None; before any call, token is None.
    bare = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "bare",
        transport=httpx.MockTransport(mock),
        clock=clock,
    )
    assert bare.ages() == {"appKey": None, "token": None}

    # Future mtime (clock skew) clamps to 0.
    skewed = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "skewed",
        transport=httpx.MockTransport(mock),
        clock=clock,
        key_mtime=clock.at + 30.0,
    )
    assert skewed.ages()["appKey"] == 0

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "data",
        transport=httpx.MockTransport(mock),
        clock=clock,
        key_mtime=clock.at - 7200.5,
    )
    assert app.ages() == {"appKey": 7200, "token": None}

    mock.routes[("GET", "/rate_limit")] = httpx.Response(
        200,
        json={
            "resources": {
                "core": {"limit": 5000, "remaining": 4990, "reset": 1_900_003_600},
                "graphql": {"limit": 5000, "remaining": 4880, "reset": 1_900_004_200},
            }
        },
    )
    config = GatewayConfig(bot=BOT, owner="o", ownerEmails=[OWNER], repositories=[REPO])
    gateway = Gateway(app, config, GatewayState(tmp_path / "state"), "owner")
    result = gateway.status("gateway-owner", ["pr-merge"])
    assert result.success
    # MockGitHub's token expires at 2030-03-17T18:33:20Z = epoch 1_900_002_800 (2800s after clock).
    assert result.data["ages"] == {"appKey": 7200, "token": 2800}
    assert "readOnlyToken" not in result.data["ages"]
    assert result.data["rateLimit"] == {
        "remaining": 4990,
        "resetAt": "2030-03-17T18:46:40Z",
        "graphql": {"remaining": 4880, "resetAt": "2030-03-17T18:56:40Z"},
    }

    # Past token expiry without a refresh, token clamps at 0 while appKey grows.
    clock.at += 3000.0
    assert app.ages() == {"appKey": 10200, "token": 0}


def test_cli_github_wires_key_file_mtime_into_github_app(tmp_path, key_pair, monkeypatch):
    from botcore_factory.gateway.cli import _github
    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.github_app import read_private_key_with_mtime

    key = tmp_path / "app.pem"
    key.write_text(key_pair[0], encoding="utf-8")
    share(key, shared=False)
    installed_at = 1_700_000_000.0
    os.utime(key, (installed_at, installed_at))
    config = GatewayConfig(
        bot=BOT,
        owner="o",
        ownerEmails=[OWNER],
        repositories=[REPO],
        githubApp={"appId": 5, "installationId": 7},
    )
    # Never re-stat the path separately after reading: permissions, content and mtime come from
    # the same open descriptor.
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *args, **kwargs: (_ for _ in ()).throw(AssertionError("used Path.stat")),
    )
    app = _github(config, tmp_path / "data", None, key)
    assert isinstance(app, GitHubApp)
    assert app._key_mtime == pytest.approx(installed_at, abs=2.0)
    assert app.ages()["appKey"] is not None and app.ages()["appKey"] > 0

    if os.name != "nt":
        # Replacing the file at the path after opening must not mix the old key with the new mtime.
        replacement = tmp_path / "replacement.pem"
        replacement.write_text("REPLACEMENT-KEY", encoding="utf-8")
        share(replacement, shared=False)
        newer_at = 1_800_000_000.0
        os.utime(replacement, (newer_at, newer_at))
        real_fdopen = os.fdopen
        replaced = False

        def replace_before_read(fd, *args, **kwargs):
            nonlocal replaced
            if not replaced:
                replaced = True
                os.replace(replacement, key)
            return real_fdopen(fd, *args, **kwargs)

        monkeypatch.setattr(os, "fdopen", replace_before_read)
        loaded_key, loaded_mtime = read_private_key_with_mtime(key)
        assert loaded_key == key_pair[0]
        assert loaded_mtime == pytest.approx(installed_at, abs=2.0)


def test_read_only_token_age_reported_when_configured_and_clamped_on_skew(tmp_path, key_pair):
    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.service import Gateway
    from botcore_factory.gateway.state import GatewayState

    clock = Clock()
    mock = MockGitHub()
    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "data",
        transport=httpx.MockTransport(mock),
        clock=clock,
        key_mtime=clock.at - 7200.0,
        read_only_token_mtime=clock.at - 86400.9,
    )
    assert app.ages() == {"appKey": 7200, "token": None, "readOnlyToken": 86400}

    mock.routes[("GET", "/rate_limit")] = httpx.Response(
        200,
        json={
            "resources": {
                "core": {"limit": 5000, "remaining": 4990, "reset": 1_900_003_600},
                "graphql": {"limit": 5000, "remaining": 4880, "reset": 1_900_004_200},
            }
        },
    )
    config = GatewayConfig(bot=BOT, owner="o", ownerEmails=[OWNER], repositories=[REPO])
    gateway = Gateway(app, config, GatewayState(tmp_path / "state"), "owner")
    result = gateway.status("gateway-owner", ["pr-merge"])
    assert result.success
    assert result.data["ages"] == {"appKey": 7200, "token": 2800, "readOnlyToken": 86400}

    # Clock skew clamps readOnlyToken at 0.
    skewed = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "skewed",
        transport=httpx.MockTransport(mock),
        clock=clock,
        read_only_token_mtime=clock.at + 45.0,
    )
    assert skewed.ages()["readOnlyToken"] == 0


def test_cli_github_wires_read_only_token_mtime_and_refuses_bad_files(
    tmp_path, key_pair, monkeypatch
):
    import click

    from botcore_factory.gateway.cli import _github
    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.github import FakeGitHub

    key = tmp_path / "app.pem"
    key.write_text(key_pair[0], encoding="utf-8")
    share(key, shared=False)

    ro = tmp_path / "read-only.token"
    secret = "github_pat_never_keep_in_memory"
    ro.write_text(f"{secret}\n", encoding="utf-8")
    share(ro, shared=False)
    ro_installed_at = 1_750_000_000.0
    os.utime(ro, (ro_installed_at, ro_installed_at))

    config = GatewayConfig(
        bot=BOT,
        owner="o",
        ownerEmails=[OWNER],
        repositories=[REPO],
        githubApp={"appId": 5, "installationId": 7},
    )
    # Must read permissions, content validation, and mtime from one open fd (no Path.stat).
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *args, **kwargs: (_ for _ in ()).throw(AssertionError("used Path.stat")),
    )
    app = _github(config, tmp_path / "data", None, key, read_only_token=ro)
    assert isinstance(app, GitHubApp)
    assert app._read_only_token_mtime == pytest.approx(ro_installed_at, abs=2.0)
    before_age = app.ages()["readOnlyToken"]
    assert before_age is not None and before_age > 0

    fake_path = tmp_path / "fake.json"
    fake_path.write_text('{"repo": "o/r", "issues": [], "pullRequests": []}', encoding="utf-8")
    fake = _github(config, tmp_path / "data", fake_path, None, read_only_token=ro)
    assert isinstance(fake, FakeGitHub)
    assert fake.ages()["readOnlyToken"] is not None and fake.ages()["readOnlyToken"] > 0

    # Empty read-only token file is refused without echoing contents.
    empty = tmp_path / "empty.token"
    empty.write_text("  \n", encoding="utf-8")
    share(empty, shared=False)
    with pytest.raises(click.UsageError, match="empty"):
        _github(config, tmp_path / "data", None, key, read_only_token=empty)

    # Group/world-readable token file is refused without echoing contents.
    share(ro, shared=True)
    with pytest.raises(click.UsageError) as perm_exc:
        _github(config, tmp_path / "data", None, key, read_only_token=ro)
    assert secret not in str(perm_exc.value)


def test_read_only_token_rotation_updates_age_live_without_restart(tmp_path, key_pair):
    import time

    from botcore_factory.gateway.cli import _github
    from botcore_factory.gateway.config import GatewayConfig

    key = tmp_path / "app.pem"
    key.write_text(key_pair[0], encoding="utf-8")
    share(key, shared=False)

    ro = tmp_path / "read-only.token"
    ro.write_text("github_pat_initial_value\n", encoding="utf-8")
    share(ro, shared=False)
    old_at = time.time() - 7200.0
    os.utime(ro, (old_at, old_at))

    config = GatewayConfig(
        bot=BOT,
        owner="o",
        ownerEmails=[OWNER],
        repositories=[REPO],
        githubApp={"appId": 5, "installationId": 7},
    )
    app = _github(config, tmp_path / "data", None, key, read_only_token=ro)
    fake_path = tmp_path / "fake.json"
    fake_path.write_text('{"repo": "o/r", "issues": [], "pullRequests": []}', encoding="utf-8")
    fake = _github(config, tmp_path / "data", fake_path, None, read_only_token=ro)
    assert app.ages()["readOnlyToken"] is not None and app.ages()["readOnlyToken"] >= 7000
    assert fake.ages()["readOnlyToken"] is not None and fake.ages()["readOnlyToken"] >= 7000

    # Rotating the read-only token file atomically updates ages.readOnlyToken live.
    rotated = tmp_path / "read-only-new.token"
    rotated.write_text("github_pat_rotated_value\n", encoding="utf-8")
    share(rotated, shared=False)
    newer_at = time.time() - 5.0
    os.utime(rotated, (newer_at, newer_at))
    os.replace(rotated, ro)
    after_app_age = app.ages()["readOnlyToken"]
    after_fake_age = fake.ages()["readOnlyToken"]
    assert after_app_age is not None and after_app_age < 60
    assert after_fake_age is not None and after_fake_age < 60


def test_set_assignees_and_queued_check_run_sorting(tmp_path, key_pair):
    """set_assignees sends PATCH /repos/.../issues/N; check_runs sorts a queued run with
    started_at=None after an older completed/cancelled run (#3292)."""
    sent: list[tuple[str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        if request.method == "PATCH" and request.url.path == f"/repos/{REPO}/issues/42":
            sent.append((request.method, request.url.path, json.loads(request.content)))
            return httpx.Response(200, json={"number": 42})
        if request.url.path == f"/repos/{REPO}/commits/{'a' * 40}/check-runs":
            return httpx.Response(
                200,
                json={
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:00:00Z",
                            "completed_at": "2030-01-01T09:00:10Z",
                            "app": {"slug": "github-actions"},
                        },
                        {
                            "id": 11,
                            "name": "ci-ok",
                            "status": "queued",
                            "conclusion": None,
                            "started_at": None,
                            "completed_at": None,
                            "app": {"slug": "github-actions"},
                        },
                    ]
                },
            )
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler),
    )
    app.set_assignees(REPO, 42, ["Falkicon"])
    assert sent == [("PATCH", f"/repos/{REPO}/issues/42", {"assignees": ["Falkicon"]})]

    runs = app.check_runs(REPO, "a" * 40)
    assert [r["id"] for r in runs] == [10, 11]
    assert runs[-1]["status"] == "queued"


def test_create_pull_forwards_custom_base_branch(tmp_path, key_pair):
    posted: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        if request.method == "POST" and request.url.path == f"/repos/{REPO}/pulls":
            posted.append(json.loads(request.content))
            return httpx.Response(201, json={"number": 99})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler),
    )
    assert app.create_pull(REPO, "fix/a", "Fix a", "Body", base="develop") == 99
    assert posted == [{"head": "fix/a", "base": "develop", "title": "Fix a", "body": "Body"}]


def test_commit_statuses_surfaces_permission_denial_distinctly(tmp_path, key_pair):
    """Astra Pass 3 B11: a 403 on GET /commits/<sha>/status raises GitHubRefused naming
    'Commit statuses: read' (never silently returning empty/missing), and the operations guide
    documents the permission."""
    from botcore_factory.gateway.github import GitHubRefused

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        if request.url.path == f"/repos/{REPO}/commits/{'a' * 40}/status":
            return httpx.Response(403, json={"message": "Resource not accessible by integration"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(GitHubRefused, match="Commit statuses: read"):
        app.commit_statuses(REPO, "a" * 40)

    ops_doc = (
        Path(__file__).resolve().parents[5] / "docs" / "operations" / "factory-gateway.md"
    ).read_text(encoding="utf-8")
    assert "commit statuses" in ops_doc.lower()


def test_commit_statuses_follows_pagination_in_app_and_gh_fallback(tmp_path, key_pair):
    """Astra Pass 3 B12: both GitHubApp.commit_statuses and GhGitHub._commit_status_only follow
    pagination so a passing required context beyond page 1 is found."""
    from botcore_factory.real_world import GhGitHub

    sha = "b" * 40
    next_url = f"https://api.github.com/repos/{REPO}/commits/{sha}/status?page=2&per_page=100"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        if request.url.path == f"/repos/{REPO}/commits/{sha}/status":
            if request.url.params.get("page") == "2":
                return httpx.Response(
                    200, json={"statuses": [{"context": "ci-ok", "state": "success"}]}
                )
            return httpx.Response(
                200,
                json={"statuses": [{"context": "other", "state": "success"}]},
                headers={"Link": f'<{next_url}>; rel="next"'},
            )
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler),
    )
    statuses = app.commit_statuses(REPO, sha)
    assert statuses == [
        {"context": "other", "state": "success"},
        {"context": "ci-ok", "state": "success"},
    ]

    # Lane gh fallback passes --paginate --slurp and scans every page.
    seen_args: list[list[str]] = []

    def fake_run(args: list[str], stdin: str | None = None, check: bool = True) -> str:
        seen_args.append(list(args))
        return json.dumps(
            [
                {"statuses": [{"context": "other", "state": "success"}]},
                {"statuses": [{"context": "ci-ok", "state": "success"}]},
            ]
        )

    gh = GhGitHub(fake_run, repository=REPO)
    assert gh._commit_status_only(sha, "ci-ok") == "success"
    assert "--paginate" in seen_args[0] and "--slurp" in seen_args[0]


def test_update_ref_classifies_token_and_dns_failures_as_unsent(tmp_path, key_pair, monkeypatch):
    """Astra Pass 7 B1: installation-token 503 and DNS resolution errors in GitHubApp.update_ref
    raise GitHubUnavailable(sent=False) so pending ownership records are restored."""
    from botcore_factory.gateway import uploads
    from botcore_factory.gateway.github import GitHubUnavailable

    def handler_503(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(503, json={"message": "Service Unavailable"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    mirror_503 = uploads.mirror_path(tmp_path / "t503", REPO)
    mirror_503.mkdir(parents=True, exist_ok=True)
    (mirror_503 / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    app_503 = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "t503",
        transport=httpx.MockTransport(handler_503),
    )
    git_called = False

    def spy_git(*args, **kwargs):
        nonlocal git_called
        git_called = True
        return ""

    monkeypatch.setattr(uploads, "git", spy_git)
    with pytest.raises(GitHubUnavailable) as exc_503:
        app_503.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
    assert exc_503.value.sent is False and not git_called

    def handler_ok(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    mirror_dns = uploads.mirror_path(tmp_path / "tdns", REPO)
    mirror_dns.mkdir(parents=True, exist_ok=True)
    (mirror_dns / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    app_dns = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "tdns",
        transport=httpx.MockTransport(handler_ok),
    )

    def fail_dns(*args, **kwargs):
        raise uploads.GitError(
            "git push failed",
            "fatal: unable to access 'https://github.com/o/r.git/': "
            "Could not resolve host: github.com",
        )

    monkeypatch.setattr(uploads, "git", fail_dns)
    with pytest.raises(GitHubUnavailable) as exc_dns:
        app_dns.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
    assert exc_dns.value.sent is False


def test_update_ref_classifies_send_pack_disconnect_as_ambiguous_unavailable(
    tmp_path, key_pair, monkeypatch
):
    """Astra Pass 7 B2: a send-pack disconnect while reading the remote response raises
    GitHubUnavailable(sent=True) so pending ownership stays intact for lost-ack reconciliation,
    while confirmed remote rejections still raise GitHubRefused."""
    from botcore_factory.gateway import uploads
    from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable

    def handler_ok(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    mirror = uploads.mirror_path(tmp_path, REPO)
    mirror.mkdir(parents=True, exist_ok=True)
    (mirror / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler_ok),
    )

    def fail_disconnect(*args, **kwargs):
        raise uploads.GitError(
            "git push failed",
            "send-pack: unexpected disconnect while reading sideband packet\n"
            "fatal: the remote end hung up unexpectedly",
        )

    monkeypatch.setattr(uploads, "git", fail_disconnect)
    with pytest.raises(GitHubUnavailable) as exc_disc:
        app.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
    assert exc_disc.value.sent is True

    def fail_rejected(*args, **kwargs):
        raise uploads.GitError(
            "git push failed",
            "! [remote rejected] fix/a -> fix/a (protected branch hook declined)",
        )

    monkeypatch.setattr(uploads, "git", fail_rejected)
    with pytest.raises(GitHubRefused):
        app.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)


def test_update_ref_classifies_missing_mirror_as_unsent(tmp_path, key_pair):
    """Astra Pass 8 B1: when the local mirror is missing, update_ref fails before contacting any
    remote and raises GitHubUnavailable(sent=False) so pending ownership is restored."""
    from botcore_factory.gateway.github import GitHubUnavailable

    def handler_ok(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "empty-mirror-dir",
        transport=httpx.MockTransport(handler_ok),
    )
    with pytest.raises(GitHubUnavailable) as exc_info:
        app.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
    assert exc_info.value.sent is False


def test_update_ref_disconnect_after_pr_hint_with_protected_branch_name_stays_ambiguous(
    tmp_path, key_pair, monkeypatch
):
    """Astra Pass 8 B2: a disconnect preceded by GitHub's pull-request hint for a branch named
    'fix/protected-mode' stays GitHubUnavailable(sent=True) instead of GitHubRefused."""
    from botcore_factory.gateway import uploads
    from botcore_factory.gateway.github import GitHubUnavailable

    def handler_ok(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    mirror = uploads.mirror_path(tmp_path, REPO)
    mirror.mkdir(parents=True, exist_ok=True)
    (mirror / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler_ok),
    )

    def fail_with_hint(*args, **kwargs):
        raise uploads.GitError(
            "git push failed",
            "remote: Create a pull request for 'fix/protected-mode' on GitHub by visiting:\n"
            "remote:   https://github.com/o/r/pull/new/fix/protected-mode\n"
            "send-pack: unexpected disconnect while reading sideband packet",
        )

    monkeypatch.setattr(uploads, "git", fail_with_hint)
    with pytest.raises(GitHubUnavailable) as exc_info:
        app.update_ref(REPO, "refs/heads/fix/protected-mode", "a" * 40, None)
    assert exc_info.value.sent is True


def test_update_ref_classifies_unreadable_mirror_probe_oserror_as_unsent(
    tmp_path, key_pair, monkeypatch
):
    """Astra Pass 9 B1: an OSError (e.g. PermissionError on Python 3.12 when probing HEAD inside
    an unsearchable mirror directory) raises GitHubUnavailable(sent=False) before Git runs."""
    import errno

    from botcore_factory.gateway import uploads
    from botcore_factory.gateway.github import GitHubUnavailable

    def handler_unexpected(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Should not contact GitHub before mirror probe: {request.url}")

    mirror = uploads.mirror_path(tmp_path, REPO)
    mirror.mkdir(parents=True, exist_ok=True)
    head_file = mirror / "HEAD"
    head_file.write_text("ref: refs/heads/main\n", encoding="utf-8")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler_unexpected),
    )

    real_is_file = Path.is_file

    def raise_perm_error(self: Path) -> bool:
        if self == head_file:
            raise PermissionError(errno.EACCES, "Permission denied", str(self))
        return real_is_file(self)

    monkeypatch.setattr(Path, "is_file", raise_perm_error)
    with pytest.raises(GitHubUnavailable) as exc_info:
        app.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
    assert exc_info.value.sent is False

    # Also verify an actual unsearchable mirror directory on POSIX raises unsent unavailable.
    monkeypatch.undo()
    if os.name != "nt" and os.geteuid() != 0:
        os.chmod(mirror, 0o600)
        try:
            with pytest.raises(GitHubUnavailable) as exc_chmod:
                app.update_ref(REPO, "refs/heads/fix/a", "a" * 40, None)
            assert exc_chmod.value.sent is False
        finally:
            os.chmod(mirror, 0o700)


def test_write_ref_files_and_delete_ref_round_trip_and_error_classification(
    tmp_path, key_pair, monkeypatch
):
    """lushly-dev/afd#3608: GitHubApp.write_ref_files builds an orphan metadata commit in its
    mirror and pushes it, and delete_ref deletes with a lease and classifies errors cleanly."""
    import subprocess

    from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable, HeadMoved

    remote_root = tmp_path / "remote"
    remote_repo = remote_root / f"{REPO}.git"
    remote_repo.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "--bare", str(remote_repo)], check=True, capture_output=True)

    ref_state: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/app/installations/7/access_tokens":
            return httpx.Response(201, json={"token": "tok", "expires_at": "2030-01-01T13:00:00Z"})
        if request.method == "GET" and request.url.path.startswith(f"/repos/{REPO}/git/ref/"):
            short = request.url.path.removeprefix(f"/repos/{REPO}/git/ref/")
            sha = ref_state.get(f"refs/{short}")
            if sha is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json={"object": {"sha": sha}})
        raise AssertionError(f"Unexpected request {request.method} {request.url}")

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "data",
        git_url=remote_root.as_uri(),
        transport=httpx.MockTransport(handler),
    )

    ref = "refs/factory/inbox/req-1"
    sha = app.write_ref_files(REPO, ref, {"request.json": '{"branch": "fix/a"}\n'}, "Handoff req-1")
    assert len(sha) == 40
    ref_state[ref] = sha
    shown = subprocess.run(
        ["git", "--git-dir", str(remote_repo), "show", f"{ref}:request.json"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    assert shown == '{"branch": "fix/a"}\n'

    # Stale expected lease raises HeadMoved without deleting the remote ref.
    with pytest.raises(HeadMoved) as moved:
        app.delete_ref(REPO, ref, "0" * 40)
    assert moved.value.head == sha

    # Matching lease deletes the remote ref.
    app.delete_ref(REPO, ref, sha)
    remaining = subprocess.run(
        ["git", "--git-dir", str(remote_repo), "for-each-ref", ref],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert remaining == ""

    # Unsafe filename is refused before touching git.
    with pytest.raises(GitHubRefused):
        app.write_ref_files(REPO, ref, {"../escape": "{}"}, "bad")

    # Credential failure before git runs is classified as sent=False.
    monkeypatch.setattr(
        app,
        "_git_env",
        lambda: (_ for _ in ()).throw(GitHubUnavailable("token 503", sent=False)),
    )
    with pytest.raises(GitHubUnavailable) as exc_cred:
        app.delete_ref(REPO, ref, sha)
    assert exc_cred.value.sent is False


def test_uploads_git_sends_binary_utf8_stdin_without_text_crlf_translation(tmp_path, monkeypatch):
    """Astra Pass 1 B2 (#3608): uploads.git runs Popen in binary mode and sends UTF-8 bytes so
    Windows never translates LF to CRLF inside mktree/hash-object stdin."""
    import subprocess

    from botcore_factory.gateway import uploads

    captured: dict[str, object] = {}

    class FakeProc:
        returncode = 0
        pid = 1234

        def communicate(self, input=None, timeout=None):  # noqa: A002
            captured["input"] = input
            return b"deadbeef\n", b""

    def fake_popen(args, **kwargs):
        captured["kwargs"] = kwargs
        return FakeProc()

    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    out = uploads.git(tmp_path, "mktree", stdin_text="100644 blob " + "a" * 40 + "\trequest.json\n")
    assert out == "deadbeef\n"
    assert not captured["kwargs"].get("text", False)
    assert isinstance(captured["input"], bytes)
    assert captured["input"].endswith(b"\trequest.json\n")
    assert b"\r\n" not in captured["input"]


def test_one_label_is_added_or_removed_without_writing_the_rest(github):
    app, mock, _ = github
    mock.routes[("POST", f"/repos/{REPO}/issues/5/labels")] = httpx.Response(200, json=[])
    mock.routes[("DELETE", f"/repos/{REPO}/issues/5/labels/status:planned")] = httpx.Response(
        200, json=[]
    )
    app.add_labels(REPO, 5, ["status:in-progress"])
    app.remove_label(REPO, 5, "status:planned")
    # A label that is not on the issue answers 404, which is the state the call asks for.
    app.remove_label(REPO, 5, "status:triage")
    added, removed, missing = mock.requests[-3:]
    assert (added.method, json.loads(added.content)) == (
        "POST",
        {"labels": ["status:in-progress"]},
    )
    assert removed.method == "DELETE"
    assert removed.url.raw_path.decode().endswith("/labels/status%3Aplanned")
    assert missing.url.raw_path.decode().endswith("/labels/status%3Atriage")
    assert not any(request.method == "PUT" for request in mock.requests)


STATELESS_TOKEN = "ghs_1234567_eyJ" + "A" * 60 + ".eyJ" + "b_" * 150 + "." + "c-d" * 45


@pytest.mark.parametrize(
    "token",
    [STATELESS_TOKEN, *(f"gh{kind}_" + "a1" * 18 for kind in "pousr")],
)
def test_redact_hides_a_whole_github_token_in_a_remote_url(token):
    """GitHub's stateless installation tokens are JWTs of about 520 characters with dots and
    dashes; a pattern that stopped at the first underscore left the rest of the token in the
    error. Classic tokens of every prefix are hidden too."""
    from botcore_factory.gateway.github_app import _redact

    text = f"fatal: https://x-access-token:{token}@github.com/o/r.git denied."
    assert _redact(text) == "fatal: https://x-access-token:[redacted]@github.com/o/r.git denied."


def test_one_issue_read_keeps_the_author_s_actor_type_so_a_mannequin_is_no_user(github):
    """#4149: GraphQL reports an actor that is neither a user nor a bot (a mannequin) by a bare
    login; without its type the plugin would trust it as the listed user of that login."""
    from botcore_factory.labels import Identity, author_identity

    app, mock, _ = github
    mock.graphql += [
        {"data": {"repository": {"issue": _issue(5, author="owner", typename="Mannequin")}}},
        {"data": {"repository": {"issue": _issue(6, author="owner")}}},
    ]
    mannequin = app.issue(REPO, 5)["author"]
    assert mannequin == {"login": "owner", "type": "Mannequin", "association": "OWNER"}
    assert author_identity(mannequin) is None
    assert author_identity(app.issue(REPO, 6)["author"]) == Identity("user", "owner")


def test_one_issue_read_gives_the_author_s_account_id(github):
    """#4168: the plugin trusts an author by kind, login and account id together, so the one
    issue read carries GraphQL's databaseId as the author's id."""
    from botcore_factory.labels import Identity, author_identity

    app, mock, _ = github
    node = _issue(7, author="owner")
    node["author"]["databaseId"] = 501
    mock.graphql += [{"data": {"repository": {"issue": node}}}]
    author = app.issue(REPO, 7)["author"]
    assert author == {"login": "owner", "type": "User", "id": 501, "association": "OWNER"}
    assert author_identity(author) == Identity("user", "owner", 501)


def test_one_issue_read_dates_intake_accepted_and_the_last_edit(github):
    """#4149: the plugin voids an acceptance older than the title's or body's last edit."""
    app, mock, _ = github
    events = {
        "nodes": [
            {
                "__typename": "LabeledEvent",
                "createdAt": "2030-01-02T00:00:00Z",
                "label": {"name": "intake:accepted"},
                "actor": {"__typename": "User", "login": OWNER_LOGIN},
            },
            {
                "__typename": "LabeledEvent",
                "createdAt": "2030-01-05T00:00:00Z",
                "label": {"name": "area:core"},
            },
            {"__typename": "RenamedTitleEvent", "createdAt": "2030-01-04T00:00:00Z"},
            None,
        ]
    }
    edited = {"lastEditedAt": "2030-01-03T00:00:00Z", "intakeEvents": events}
    mock.graphql += [
        {"data": {"repository": {"issue": _issue(5) | edited}}},
        {"data": {"repository": {"issue": _issue(6)}}},
    ]
    one = app.issue(REPO, 5)
    assert (one["acceptedAt"], one["editedAt"]) == ("2030-01-02T00:00:00Z", "2030-01-04T00:00:00Z")
    query = json.loads(mock.requests[-1].content)["query"]
    assert "lastEditedAt" in query and "LABELED_EVENT" in query and "RENAMED_TITLE_EVENT" in query
    undated = app.issue(REPO, 6)
    assert (undated["acceptedAt"], undated["editedAt"]) == (None, None)


def _accepted_by(*adds):
    """An issue whose ``intake:accepted`` was added by each ``(at, typename, login)`` in turn."""
    nodes = [
        {
            "__typename": "LabeledEvent",
            "createdAt": at,
            "label": {"name": "intake:accepted"},
            "actor": {"__typename": typename, "login": login} if login else None,
        }
        for at, typename, login in adds
    ]
    return {"intakeEvents": {"nodes": nodes}}


@pytest.mark.parametrize(
    ("adds", "accepted"),
    [
        # The owner, or the App on the owner route (GraphQL drops the bot's [bot]), dates it.
        ([("2030-01-02T00:00:00Z", "User", OWNER_LOGIN.upper())], "2030-01-02T00:00:00Z"),
        ([("2030-01-02T00:00:00Z", "Bot", BOT.removesuffix("[bot]"))], "2030-01-02T00:00:00Z"),
        # A collaborator with triage permission, or an actor GitHub no longer shows, does not.
        ([("2030-01-02T00:00:00Z", "User", "example-triager")], None),
        ([("2030-01-02T00:00:00Z", "User", None)], None),
        # A user whose login merely ends like the App's is not the App, and the owner's login
        # on another actor type (an imported Mannequin, an organisation) is not the owner.
        ([("2030-01-02T00:00:00Z", "User", BOT)], None),
        ([("2030-01-02T00:00:00Z", "Mannequin", OWNER_LOGIN)], None),
        ([("2030-01-02T00:00:00Z", "Organization", OWNER_LOGIN)], None),
        ([("2030-01-02T00:00:00Z", "Bot", OWNER_LOGIN)], None),
        # In the same second, which add came last is unknown: another actor's voids it either way.
        (
            [
                ("2030-01-02T00:00:00Z", "User", OWNER_LOGIN),
                ("2030-01-02T00:00:00Z", "User", "example-triager"),
            ],
            None,
        ),
        (
            [
                ("2030-01-02T00:00:00Z", "User", "example-triager"),
                ("2030-01-02T00:00:00Z", "User", OWNER_LOGIN),
            ],
            None,
        ),
        (
            [
                ("2030-01-02T00:00:00Z", "User", OWNER_LOGIN),
                ("2030-01-02T00:00:00Z", "Bot", BOT.removesuffix("[bot]")),
            ],
            "2030-01-02T00:00:00Z",
        ),
        # Only the last add counts: a collaborator's re-add after the owner's voids it.
        (
            [
                ("2030-01-02T00:00:00Z", "User", OWNER_LOGIN),
                ("2030-01-03T00:00:00Z", "User", "example-triager"),
            ],
            None,
        ),
        (
            [
                ("2030-01-03T00:00:00Z", "User", "example-triager"),
                ("2030-01-02T00:00:00Z", "User", OWNER_LOGIN),
            ],
            None,
        ),
    ],
    ids=[
        "owner",
        "app",
        "triager",
        "no-actor",
        "user-named-like-the-app",
        "mannequin-owner",
        "organization-owner",
        "bot-owner",
        "same-second-owner-first",
        "same-second-triager-first",
        "same-second-owner-and-app",
        "re-added",
        "unordered",
    ],
)
def test_only_the_owner_s_or_the_app_s_intake_accepted_is_dated(github, adds, accepted):
    """#4343: the label's actor decides whether an acceptance counts, not the label alone."""
    app, mock, _ = github
    mock.graphql.append({"data": {"repository": {"issue": _issue(5) | _accepted_by(*adds)}}})
    assert app.issue(REPO, 5)["acceptedAt"] == accepted
    query = json.loads(mock.requests[-1].content)["query"]
    assert "actor { __typename login }" in query


def test_the_app_counts_alone_when_no_owner_is_configured(key_pair, tmp_path):
    mock = MockGitHub()
    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=key_pair[0],
        bot=BOT,
        data_dir=tmp_path / "data",
        transport=httpx.MockTransport(mock),
        clock=Clock(),
    )
    at = "2030-01-02T00:00:00Z"
    mock.graphql += [
        {"data": {"repository": {"issue": _issue(5) | _accepted_by((at, "User", OWNER_LOGIN))}}},
        {
            "data": {
                "repository": {"issue": _issue(6) | _accepted_by((at, "Bot", "example-factory"))}
            }
        },
    ]
    assert app.issue(REPO, 5)["acceptedAt"] is None
    assert app.issue(REPO, 6)["acceptedAt"] == at


def test_file_reads_the_default_branch_and_fails_closed_on_what_it_cannot_read(github):
    app, mock, _ = github
    path = "scripts/policy/trusted-authors.json"
    url = f"/repos/{REPO}/contents/{path}"
    encoded = base64.b64encode(b'{"schemaVersion": 1}').decode()
    mock.routes[("GET", url)] = httpx.Response(
        200, json={"type": "file", "encoding": "base64", "content": encoded}
    )
    assert app.file(REPO, path) == '{"schemaVersion": 1}'
    assert "ref" not in mock.requests[-1].url.params  # The default branch, never a branch's copy.
    mock.routes[("GET", url)] = httpx.Response(404, json={"message": "Not Found"})
    assert app.file(REPO, path) is None
    for body in (
        [{"type": "file"}],  # A directory listing.
        {"type": "submodule"},
        {"type": "file", "encoding": "none", "content": ""},  # Over GitHub's 1 MB limit.
        {"type": "file", "encoding": "base64", "content": base64.b64encode(b"\xff").decode()},
    ):
        mock.routes[("GET", url)] = httpx.Response(200, json=body)
        with pytest.raises(UnusableFile):
            app.file(REPO, path)
    # A refusal is not an unusable file: it fails the caller as itself.
    mock.routes[("GET", url)] = httpx.Response(403, json={"message": "Resource not accessible"})
    with pytest.raises(GitHubRefused) as refused:
        app.file(REPO, path)
    assert not isinstance(refused.value, UnusableFile)


def _intake_page(nodes, older=None):
    """One page of intake events, with a cursor to an older page when ``older`` is given."""
    info = {"hasPreviousPage": older is not None, "startCursor": older}
    return {"intakeEvents": {"pageInfo": info, "nodes": nodes}}


#: An issue that carries intake:accepted now: only such an issue's timeline is paged.
ACCEPTED_NOW = {"labels": {"nodes": [{"name": "status:planned"}, {"name": "intake:accepted"}]}}


def _labeled(at, name="area:core", typename="User", login="someone"):
    return {
        "__typename": "LabeledEvent",
        "createdAt": at,
        "label": {"name": name},
        "actor": {"__typename": typename, "login": login},
    }


def test_the_dated_read_pages_back_past_100_events_to_the_acceptance(github):
    """#4343: an acceptance behind the last 100 label events is found, not read as undated."""
    app, mock, _ = github
    recent = [_labeled(f"2030-01-03T00:{n // 60:02d}:{n % 60:02d}Z") for n in range(100)]
    accepted = _labeled("2030-01-02T00:00:00Z", "intake:accepted", "User", OWNER_LOGIN)
    mock.graphql += [
        {
            "data": {
                "repository": {"issue": _issue(5) | ACCEPTED_NOW | _intake_page(recent, older="c1")}
            }
        },
        # The add opens its page, so the page before is read for an add in the same second.
        {"data": {"repository": {"issue": _intake_page([accepted], older="c0")}}},
        {"data": {"repository": {"issue": _intake_page([_labeled("2030-01-01T00:00:00Z")], "x")}}},
    ]
    assert app.issue(REPO, 5)["acceptedAt"] == "2030-01-02T00:00:00Z"
    pages = [json.loads(r.content)["variables"] for r in mock.requests[-2:]]
    assert [v["before"] for v in pages] == ["c1", "c0"] and pages[0]["number"] == 5
    assert mock.graphql == []  # An older second in hand: the page before "x" is not read.


def test_an_add_in_the_same_second_on_the_older_page_leaves_it_undated(github):
    """The owner's add opens the newer page; a collaborator's in the same second sits before."""
    app, mock, _ = github
    at = "2030-01-02T00:00:00Z"
    mine = _labeled(at, "intake:accepted", "User", OWNER_LOGIN)
    theirs = _labeled(at, "intake:accepted", "User", "collaborator")
    mock.graphql += [
        {
            "data": {
                "repository": {"issue": _issue(5) | ACCEPTED_NOW | _intake_page([mine], older="c1")}
            }
        },
        {"data": {"repository": {"issue": _intake_page([theirs])}}},
    ]
    assert app.issue(REPO, 5)["acceptedAt"] is None


def test_the_dated_read_stops_after_its_page_limit_and_reads_no_page_it_need_not(github):
    from botcore_factory.gateway.github_app import INTAKE_PAGES

    app, mock, _ = github
    page = _intake_page([_labeled("2030-01-03T00:00:00Z")], older="c")
    mock.graphql.append({"data": {"repository": {"issue": _issue(5) | ACCEPTED_NOW | page}}})
    mock.graphql += [{"data": {"repository": {"issue": page}}}] * INTAKE_PAGES
    assert app.issue(REPO, 5)["acceptedAt"] is None  # Undated: the issue stays held.
    assert mock.graphql == []
    accepted = _labeled("2030-01-02T00:00:00Z", "intake:accepted", "User", OWNER_LOGIN)
    newer = _labeled("2030-01-03T00:00:00Z")
    earlier = _labeled("2030-01-01T00:00:00Z")
    first = _issue(6) | ACCEPTED_NOW | _intake_page([earlier, accepted, newer], older="c")
    mock.graphql.append({"data": {"repository": {"issue": first}}})
    before = len(mock.requests)
    assert app.issue(REPO, 6)["acceptedAt"] == "2030-01-02T00:00:00Z"
    assert len(mock.requests) == before + 1


def test_an_acceptance_the_read_cannot_finish_judging_reads_as_undated(github):
    """#4343: when older events could still change the answer and are not read, the owner's
    add in hand does not count: at the page cap with the add opening the oldest page read, or
    when GitHub gives no older page."""
    from botcore_factory.gateway.github_app import INTAKE_PAGES

    app, mock, _ = github
    at = "2030-01-02T00:00:00Z"
    mine = _labeled(at, "intake:accepted", "User", OWNER_LOGIN)
    same_second = _intake_page([_labeled(at)], older="c")
    first = _issue(5) | ACCEPTED_NOW | _intake_page([mine], older="c")
    mock.graphql.append({"data": {"repository": {"issue": first}}})
    mock.graphql += [{"data": {"repository": {"issue": same_second}}}] * INTAKE_PAGES
    assert app.issue(REPO, 5)["acceptedAt"] is None
    assert mock.graphql == []
    first = _issue(6) | ACCEPTED_NOW | _intake_page([mine], older="c")
    mock.graphql += [
        {"data": {"repository": {"issue": first}}},
        {"data": {"repository": {"issue": None}}},
    ]
    assert app.issue(REPO, 6)["acceptedAt"] is None


def test_an_event_github_gave_as_null_leaves_the_acceptance_undated(github):
    """#4343: an event GitHub gives as null (partial data) may be a later add or an edit; on
    the first page, or on an older page that says it is the last, the add in hand does not
    count."""
    app, mock, _ = github
    at = "2030-01-02T00:00:00Z"
    mine = _labeled(at, "intake:accepted", "User", OWNER_LOGIN)
    issue = _issue(5) | ACCEPTED_NOW | _intake_page([mine, None])
    mock.graphql.append({"data": {"repository": {"issue": issue}}})
    assert app.issue(REPO, 5)["acceptedAt"] is None
    first = _issue(6) | ACCEPTED_NOW | _intake_page([mine], older="c")
    for older in ([None], None):
        mock.graphql += [
            {"data": {"repository": {"issue": first}}},
            {"data": {"repository": {"issue": _intake_page(older)}}},
        ]
        assert app.issue(REPO, 6)["acceptedAt"] is None, older
    assert mock.graphql == []


def test_an_undated_add_leaves_the_acceptance_undated(github):
    """An add GitHub gives no date may be the latest, a collaborator's: none counts."""
    app, mock, _ = github
    mine = _labeled("2030-01-02T00:00:00Z", "intake:accepted", "User", OWNER_LOGIN)
    theirs = {**_labeled(None, "intake:accepted", "User", "collaborator")}
    earlier = _labeled("2030-01-01T00:00:00Z")
    issue = _issue(5) | ACCEPTED_NOW | _intake_page([earlier, mine, theirs])
    mock.graphql.append({"data": {"repository": {"issue": issue}}})
    assert app.issue(REPO, 5)["acceptedAt"] is None


def test_an_issue_without_the_label_costs_no_older_page(github):
    app, mock, _ = github
    page = _intake_page([_labeled("2030-01-03T00:00:00Z")], older="c")
    mock.graphql.append({"data": {"repository": {"issue": _issue(5) | page}}})
    assert app.issue(REPO, 5)["acceptedAt"] is None
    assert [r.url.path for r in mock.requests].count("/graphql") == 1


def test_issue_marks_closed_by_truncated_on_has_next_page_or_null_node(github):
    """#4976: incomplete closing-PR references propagate closedByTruncated so reservation
    admission fails closed rather than treating the issue as clear."""
    app, mock, _ = github
    pr_node = {"number": 42, "repository": {"nameWithOwner": REPO}}

    # Complete single page -> no truncation flag.
    clean = _issue(10) | {
        "closedByPullRequestsReferences": {"pageInfo": {"hasNextPage": False}, "nodes": [pr_node]}
    }
    mock.graphql.append({"data": {"repository": {"issue": clean}}})
    got_clean = app.issue(REPO, 10)
    assert got_clean["closedBy"] == [42]
    assert "closedByTruncated" not in got_clean

    # hasNextPage=True -> truncated.
    paged = _issue(11) | {
        "closedByPullRequestsReferences": {"pageInfo": {"hasNextPage": True}, "nodes": [pr_node]}
    }
    mock.graphql.append({"data": {"repository": {"issue": paged}}})
    got_paged = app.issue(REPO, 11)
    assert got_paged["closedBy"] == [42]
    assert got_paged["closedByTruncated"] is True

    # Null node (unreadable PR) -> truncated.
    unreadable = _issue(12) | {
        "closedByPullRequestsReferences": {
            "pageInfo": {"hasNextPage": False},
            "nodes": [pr_node, None],
        }
    }
    mock.graphql.append({"data": {"repository": {"issue": unreadable}}})
    got_unreadable = app.issue(REPO, 12)
    assert got_unreadable["closedBy"] == [42]
    assert got_unreadable["closedByTruncated"] is True

    # No list at all, as partial data gives it -> truncated, never "nobody closes it" (#5501).
    for absent in (None, {"pageInfo": {"hasNextPage": False}, "nodes": None}):
        node = _issue(13) | {"closedByPullRequestsReferences": absent}
        mock.graphql.append({"data": {"repository": {"issue": node}}})
        assert app.issue(REPO, 13)["closedByTruncated"] is True


def test_a_listed_comment_says_when_it_was_last_edited(github):
    """The claim recovery tells an edited comment from an untouched one by it (#5504)."""
    app, mock, _ = github
    made, edited = "2030-02-03T08:10:00Z", "2030-02-03T09:10:00Z"
    row = {"id": 11, "created_at": made, "body": "Hi", "user": None}
    mock.routes[("GET", f"/repos/{REPO}/issues/101/comments")] = lambda _req: httpx.Response(
        200, json=[{**row, "updated_at": made}, {**row, "id": 12, "updated_at": edited}]
    )
    rows = app.comments(REPO, 101)
    assert [(r["author"], r["at"], r["updated"]) for r in rows] == [
        (None, made, made),
        (None, made, edited),
    ]


def test_one_issue_names_the_authors_of_its_deleted_comments_or_says_nothing(github):
    """#5501: a list GitHub gave in part must not read as no deletion."""
    app, mock, _ = github
    bot = {"deletedCommentAuthor": {"__typename": "Bot", "login": "example-factory"}}
    gone, whole = {"deletedCommentAuthor": None}, {"hasPreviousPage": False}
    for deletions, expected in [
        ({"pageInfo": whole, "nodes": []}, []),
        ({"pageInfo": whole, "nodes": [bot, gone]}, ["example-factory[bot]", None]),
        ({"pageInfo": {"hasPreviousPage": True}, "nodes": [bot]}, "unknown"),
        ({"pageInfo": whole, "nodes": [bot, None]}, "unknown"),
        ({"pageInfo": whole, "nodes": None}, "unknown"),
        (None, "unknown"),
    ]:
        node = _issue(5) | {"deletions": deletions}
        mock.graphql.append({"data": {"repository": {"issue": node}}})
        assert app.issue(REPO, 5).get("deletedComments", "unknown") == expected
    assert "COMMENT_DELETED_EVENT" in json.loads(mock.requests[-1].content)["query"]


# ── G3 conditional REST ETag / If-None-Match polling (#3471) ────────────


def test_conditional_rest_reads_send_if_none_match_and_reuse_cached_bodies_on_304(github):
    """#3471: repeat REST reads send If-None-Match, reuse a deep-copied cached body on 304,
    and update the cached ETag when GitHub answers 200 with a newer version."""
    app, mock, _ = github
    head = "a" * 40
    versions = {"pull": 1, "checks": 1, "statuses": 1, "workflows": 1, "events": 1, "comments": 1}

    def pull_handler(req: httpx.Request) -> httpx.Response:
        tag = f'"pull-v{versions["pull"]}"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json={
                "number": 45,
                "state": "closed" if versions["pull"] > 1 else "open",
                "merged": versions["pull"] > 1,
                "merged_at": "2030-02-03T10:00:00Z" if versions["pull"] > 1 else None,
                "head": {"sha": head, "ref": "feat/g3"},
                "draft": False,
            },
        )

    def checks_handler(req: httpx.Request) -> httpx.Response:
        tag = f'"checks-v{versions["checks"]}"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json={
                "check_runs": [
                    {
                        "id": 10,
                        "name": "ci-ok",
                        "status": "completed",
                        "conclusion": "success",
                        "started_at": "2030-02-03T09:00:00Z",
                    }
                ]
            },
        )

    def statuses_handler(req: httpx.Request) -> httpx.Response:
        tag = '"status-v1"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json={"statuses": [{"context": "ci/lint", "state": "success"}]},
        )

    def workflows_handler(req: httpx.Request) -> httpx.Response:
        tag = '"wf-v1"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json={
                "workflow_runs": [
                    {
                        "id": 20,
                        "name": "CI",
                        "status": "queued",
                        "conclusion": None,
                        "created_at": "2030-02-03T09:00:00Z",
                    }
                ]
            },
        )

    def events_handler(req: httpx.Request) -> httpx.Response:
        tag = '"events-v1"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json=[
                {
                    "id": 91,
                    "event": "labeled",
                    "created_at": "2030-02-03T09:05:00Z",
                    "actor": {"login": OWNER_LOGIN, "type": "User"},
                    "issue": {"number": 101},
                }
            ],
        )

    def comments_handler(req: httpx.Request) -> httpx.Response:
        tag = '"comments-v1"'
        if req.headers.get("If-None-Match") == tag:
            return httpx.Response(304, headers={"ETag": tag})
        return httpx.Response(
            200,
            headers={"ETag": tag},
            json=[
                {
                    "id": 77,
                    "created_at": "2030-02-03T09:10:00Z",
                    "updated_at": "2030-02-03T09:10:00Z",
                    "body": "Go ahead",
                    "user": {"login": OWNER_LOGIN, "type": "User"},
                    "issue_url": f"https://api.github.com/repos/{REPO}/issues/101",
                }
            ],
        )

    mock.routes[("GET", f"/repos/{REPO}/pulls/45")] = pull_handler
    mock.routes[("GET", f"/repos/{REPO}/commits/{head}/check-runs")] = checks_handler
    mock.routes[("GET", f"/repos/{REPO}/commits/{head}/status")] = statuses_handler
    mock.routes[("GET", f"/repos/{REPO}/actions/runs")] = workflows_handler
    mock.routes[("GET", f"/repos/{REPO}/issues/events")] = events_handler
    mock.routes[("GET", f"/repos/{REPO}/issues/comments")] = comments_handler

    first_pull = app.pull_rest(REPO, 45)
    assert first_pull and first_pull["state"] == "open"
    first_pull["state"] = "mutated-by-caller"
    second_pull = app.pull_rest(REPO, 45)
    assert second_pull and second_pull["state"] == "open"
    pull_reqs = [r for r in mock.requests if r.url.path == f"/repos/{REPO}/pulls/45"]
    assert "If-None-Match" not in pull_reqs[0].headers
    assert pull_reqs[1].headers["If-None-Match"] == '"pull-v1"'
    # Version changes on GitHub -> 200 with new ETag updates cache.
    versions["pull"] = 2
    third_pull = app.pull_rest(REPO, 45)
    assert third_pull and third_pull["state"] == "merged" and third_pull["merged"] is True
    assert app.pull_rest(REPO, 45)["state"] == "merged"
    pull_reqs = [r for r in mock.requests if r.url.path == f"/repos/{REPO}/pulls/45"]
    assert pull_reqs[3].headers["If-None-Match"] == '"pull-v2"'

    # All conditional list feeds reuse cached payloads on 304 and send If-None-Match.
    for call_fn, expected_tag, path in [
        (
            lambda: app.check_runs(REPO, head),
            '"checks-v1"',
            f"/repos/{REPO}/commits/{head}/check-runs",
        ),
        (
            lambda: app.commit_statuses(REPO, head),
            '"status-v1"',
            f"/repos/{REPO}/commits/{head}/status",
        ),
        (lambda: app.workflow_runs(REPO, head), '"wf-v1"', f"/repos/{REPO}/actions/runs"),
        (lambda: app.issue_events(REPO), '"events-v1"', f"/repos/{REPO}/issues/events"),
        (lambda: app.comment_feed(REPO), '"comments-v1"', f"/repos/{REPO}/issues/comments"),
    ]:
        first = call_fn()
        assert len(first) == 1
        first[0]["mutated"] = True
        second = call_fn()
        assert len(second) == 1 and "mutated" not in second[0]
        reqs = [r for r in mock.requests if r.url.path == path]
        assert "If-None-Match" not in reqs[0].headers
        assert reqs[1].headers["If-None-Match"] == expected_tag


def test_conditional_rest_drops_stale_etag_on_404_or_missing_etag_and_refuses_cold_304(github):
    """#3471: 404 or a 200 without ETag drops any cached entry; a cold 304 fails closed."""
    app, mock, _ = github
    head = "b" * 40
    responses = [
        httpx.Response(
            200,
            headers={"ETag": '"p1"'},
            json={"number": 9, "state": "open", "head": {"sha": head, "ref": "fix/x"}},
        ),
        httpx.Response(404, json={"message": "Not Found"}),
        httpx.Response(
            200,
            json={"number": 9, "state": "open", "head": {"sha": head, "ref": "fix/x"}},
        ),
        httpx.Response(304),
    ]
    mock.routes[("GET", f"/repos/{REPO}/pulls/9")] = lambda _req: responses.pop(0)

    assert app.pull_rest(REPO, 9)["number"] == 9
    assert app.pull_rest(REPO, 9) is None  # 404 drops ETag
    assert app.pull_rest(REPO, 9)["number"] == 9  # 200 without ETag leaves cache empty
    reqs = [r for r in mock.requests if r.url.path == f"/repos/{REPO}/pulls/9"]
    assert reqs[1].headers["If-None-Match"] == '"p1"'
    assert "If-None-Match" not in reqs[2].headers
    with pytest.raises(GitHubUnavailable, match="304 without a cached ETag"):
        app.pull_rest(REPO, 9)

    # Cold 304 on a paged conditional read also raises GitHubUnavailable(sent=False).
    mock.routes[("GET", f"/repos/{REPO}/commits/{head}/check-runs")] = httpx.Response(304)
    with pytest.raises(GitHubUnavailable, match="304 without a cached ETag") as exc:
        app.check_runs(REPO, head)
    assert exc.value.sent is False


def test_conditional_pages_caches_next_links_and_lru_evicts_oldest(github):
    """#3471: multi-page conditional reads cache Link: next per page, and ConditionalCache
    enforces bounded LRU eviction."""
    from botcore_factory.gateway.etag_cache import ConditionalCache

    app, mock, _ = github
    head = "c" * 40
    base_path = f"/repos/{REPO}/commits/{head}/check-runs"
    page2_url = f"https://api.github.com{base_path}?page=2"

    def paged_checks(req: httpx.Request) -> httpx.Response:
        page = req.url.params.get("page")
        if page == "2":
            if req.headers.get("If-None-Match") == '"p2"':
                return httpx.Response(304, headers={"ETag": '"p2"'})
            return httpx.Response(
                200,
                headers={"ETag": '"p2"'},
                json={"check_runs": [{"id": 2, "name": "two", "status": "completed"}]},
            )
        if req.headers.get("If-None-Match") == '"p1"':
            return httpx.Response(304, headers={"ETag": '"p1"'})
        return httpx.Response(
            200,
            headers={"ETag": '"p1"', "Link": f'<{page2_url}>; rel="next"'},
            json={"check_runs": [{"id": 1, "name": "one", "status": "completed"}]},
        )

    mock.routes[("GET", base_path)] = paged_checks
    first = app.check_runs(REPO, head)
    second = app.check_runs(REPO, head)
    assert [r["name"] for r in first] == ["one", "two"]
    assert [r["name"] for r in second] == ["one", "two"]
    reqs = [r for r in mock.requests if r.url.path == base_path]
    assert len(reqs) == 4
    assert reqs[2].headers["If-None-Match"] == '"p1"'
    assert reqs[3].headers["If-None-Match"] == '"p2"'

    cache = ConditionalCache(max_entries=2)
    k1, k2, k3 = cache.key("/a", None), cache.key("/b", None), cache.key("/c", None)
    cache.put(k1, '"1"', {"a": 1}, None)
    cache.put(k2, '"2"', {"b": 2}, None)
    assert cache.get(k1) is not None  # Touch k1 so k2 is least recently used.
    cache.put(k3, '"3"', {"c": 3}, None)
    assert len(cache) == 2
    assert cache.get(k1) is not None and cache.get(k3) is not None and cache.get(k2) is None
