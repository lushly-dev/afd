"""evidence-publish's check-only walkthrough mode (#5456): what is shown of the installed App's
support for a pull request's video, from GitHub reads and an authorized pilot's receipt.

Offline and synthetic throughout: a fake GitHub, invented artifacts and no media."""

from __future__ import annotations

import json

import httpx
import pytest
from gateway_test_helper import FakeGatewayHarness
from test_github_app import MockGitHub

from botcore_factory.gateway.cache import WRITES
from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable
from botcore_factory.gateway.github_app import GitHubApp
from botcore_factory.gateway.maintenance import place_hold

REPO = "o/r"
APP = "factory-bot[bot]"
PERSON = "a-person"
HOLDER = {"branch": "fix/ux", "machine": "host-1a2b3c4d"}
HEAD = "a" * 40
OLD = "b" * 40
VIDEO = "https://github.com/user-attachments/assets/11111111-2222-4333-8444-555555555555"
OTHER_VIDEO = "https://github.com/user-attachments/assets/99999999-2222-4333-8444-555555555555"
BODY = f"# Synthetic walkthrough\n\nIs the order clear?\n\n{VIDEO}\n"
PILOT = {"exit_status": 0, "uploaded_by": APP, "video": VIDEO, "verified": "full-decode"}


def saved(**changes):
    return {
        "number": 3,
        "name": "UI walkthrough",
        "creator": APP,
        "updatedBy": None,
        "head": HEAD,
        "body": BODY,
        **changes,
    }


def world(tmp_path, artifacts=(), **pull):
    row = {
        "number": 12,
        "title": "UX",
        "state": "open",
        "branch": HOLDER["branch"],
        "head": HEAD,
        "artifacts": list(artifacts),
        **pull,
    }
    issue = {"number": 7, "title": "UX", "state": "open", "labels": []}
    gw = FakeGatewayHarness(
        tmp_path / "gw", repo=REPO, fixture={"issues": [issue], "pullRequests": [row]}
    )
    claim = {"repo": REPO, "numbers": [7], "holder": HOLDER}
    assert gw.call("session", "issue-claim", claim)["success"]
    return gw


def check(gw, pilot=None, route="session", actor_id=None, **changes):
    wanted = {"pr": 12, **({"pilot": pilot} if pilot else {})}
    arguments = {
        "repo": REPO,
        "number": 7,
        "holder": HOLDER,
        "head": HEAD,
        "check_walkthrough": wanted,
        **changes,
    }
    return gw.call(route, "evidence-publish", arguments, actor_id=actor_id)


def statuses(data):
    parts = ("artifactRead", "documentPublication", "nativeAttachment")
    return [data[part]["status"] for part in parts]


def test_a_readable_pull_request_with_no_pilot_shows_only_the_artifact_read(tmp_path):
    result = check(world(tmp_path))
    assert result["success"], result
    data = result["data"]
    assert statuses(data) == ["supported", "unproven", "unproven"]
    assert (data["outcome"], data["uploads"], data["changed"]) == ("unproven", "off", False)
    assert "evidence-publish" in data["alternative"]


def test_a_document_the_app_saved_shows_nothing_about_video(tmp_path):
    data = check(world(tmp_path, [saved()]))["data"]
    assert statuses(data) == ["supported", "supported", "unproven"]
    assert data["outcome"] == "unproven" and data["artifact"] == 3


@pytest.mark.parametrize("status", [403, 404])
def test_a_refused_artifact_read_is_unsupported(tmp_path, status):
    data = check(world(tmp_path, artifactsRefused=status))["data"]
    assert statuses(data) == ["unsupported", "unproven", "unproven"]
    assert data["outcome"] == "unsupported"
    assert data["artifactRead"]["httpStatus"] == status


@pytest.mark.parametrize("status", [422, 0])
def test_an_answer_that_settles_nothing_is_unproven(tmp_path, monkeypatch, status):
    gw = world(tmp_path)

    def odd(*_):
        raise GitHubRefused(status, "odd")

    monkeypatch.setattr(gw.raw_github, "pull_artifacts", odd)
    data = check(gw)["data"]
    assert statuses(data) == ["unproven"] * 3 and data["outcome"] == "unproven"


def test_an_outage_during_the_read_is_retried_not_called_unsupported(tmp_path, monkeypatch):
    gw = world(tmp_path)

    def down(*_):
        raise GitHubUnavailable("GitHub answered 503")

    monkeypatch.setattr(gw.raw_github, "pull_artifacts", down)
    result = check(gw)
    assert result["error"]["code"] == "GITHUB_UNAVAILABLE" and result["error"]["retryable"]


@pytest.mark.parametrize(
    "artifact",
    [
        saved(creator=PERSON),  # A signed-in user's, as the #5067 pilot's was.
        saved(creator="github-actions[bot]"),
        saved(updatedBy=PERSON),
        saved(name="Other report"),
        saved(head=OLD),
        saved(head=None),
        saved(body="  \n"),
    ],
    ids=["user", "actions", "edited-by-user", "other-name", "stale", "no-commit", "blank"],
)
def test_only_the_app_s_own_document_for_the_tested_head_counts(tmp_path, artifact):
    data = check(world(tmp_path, [artifact]), PILOT)["data"]
    assert statuses(data) == ["supported", "unproven", "unproven"]
    assert data["outcome"] == "unproven"


def test_two_walkthroughs_of_the_app_are_ambiguous(tmp_path):
    data = check(world(tmp_path, [saved(), saved(number=4)]), PILOT)["data"]
    assert statuses(data) == ["supported", "unproven", "unproven"]


def test_another_account_s_walkthrough_beside_the_app_s_is_left_out(tmp_path):
    data = check(world(tmp_path, [saved(number=9, creator=PERSON), saved()]), PILOT)["data"]
    assert (data["outcome"], data["artifact"]) == ("reported", 3)


def test_an_earlier_head_s_walkthrough_does_not_hide_the_tested_one(tmp_path):
    data = check(world(tmp_path, [saved(number=2, head=OLD), saved()]), PILOT)["data"]
    assert (data["outcome"], data["artifact"]) == ("reported", 3)


@pytest.mark.parametrize(
    ("body", "pilot"),
    [
        (BODY, {**PILOT, "exit_status": 1}),
        ("# Saved, with no video\n", {**PILOT, "exit_status": 1, "verified": "none"}),
        ("# Saved, with no video\n", PILOT),
        (BODY.replace(VIDEO, OTHER_VIDEO), PILOT),
        (f"The clip would be at {VIDEO}.\n", PILOT),
        (f"Watch it:\n{VIDEO}\n", PILOT),
        (f"# Code\n\n```text\n\n{VIDEO}\n\n```\n", PILOT),
        (f"# Code\n\n    {VIDEO}\n", PILOT),
        (f"# Hidden\n\n<!--\n\n{VIDEO}\n\n-->\n", PILOT),
        (BODY, {**PILOT, "verified": "failed"}),
    ],
    ids=[
        "nonzero-exit",
        "failed-upload",
        "missing",
        "another-clip",
        "only-mentioned",
        "in-a-paragraph",
        "fenced",
        "indented",
        "commented-out",
        "broken-clip",
    ],
)
def test_saved_markdown_with_a_failed_attachment_is_a_partial_failure(tmp_path, body, pilot):
    result = check(world(tmp_path, [saved(body=body)]), pilot)
    assert result["success"] is False
    assert result["error"]["code"] == "WALKTHROUGH_PARTIAL"
    details = result["error"]["details"]
    assert statuses(details) == ["supported", "supported", "failed"]
    assert (details["outcome"], details["uploads"]) == ("partial-failure", "off")


@pytest.mark.parametrize(
    ("artifacts", "refused", "code", "said"),
    [
        ([], None, "WALKTHROUGH_FAILED", "no UI walkthrough was saved"),
        ([saved(creator=PERSON)], None, "WALKTHROUGH_FAILED", "no UI walkthrough was saved"),
        ([saved(head=OLD)], None, "WALKTHROUGH_FAILED", "no UI walkthrough was saved"),
        ([], 403, "WALKTHROUGH_FAILED", "could not be read"),
        ([saved(head=None)], None, "WALKTHROUGH_PARTIAL", "was saved without"),
        ([saved(), saved(number=4)], None, "WALKTHROUGH_PARTIAL", "was saved without"),
    ],
    ids=["nothing", "another-account", "earlier-head", "unreadable", "no-commit", "twice"],
)
@pytest.mark.parametrize("failure", [{"exit_status": 1}, {"verified": "failed"}])
def test_a_failed_pilot_says_whether_the_app_s_markdown_was_saved(
    tmp_path, artifacts, refused, code, said, failure
):
    gw = world(tmp_path, artifacts, artifactsRefused=refused)
    result = check(gw, {**PILOT, **failure})
    assert result["error"]["code"] == code and said in result["error"]["message"]


@pytest.mark.parametrize(
    "changes",
    [
        {"uploaded_by": PERSON},
        {"uploaded_by": PERSON, "exit_status": 1},
        {"uploaded_by": "github-actions[bot]"},
        {"verified": "none"},
    ],
    ids=["user-upload", "user-failure", "actions-upload", "not-played"],
)
def test_a_clip_the_app_did_not_upload_or_nobody_played_stays_unproven(tmp_path, changes):
    data = check(world(tmp_path, [saved()]), {**PILOT, **changes})["data"]
    assert statuses(data) == ["supported", "supported", "unproven"]
    assert data["outcome"] == "unproven"


@pytest.mark.parametrize("verified", ["playback", "full-decode"])
def test_a_whole_receipt_is_only_reported_and_turns_nothing_on(tmp_path, verified):
    gw = world(tmp_path, [saved()])
    before = gw.world_data()
    data = check(gw, {**PILOT, "verified": verified})["data"]
    assert statuses(data) == ["supported", "supported", "reported"]
    assert (data["outcome"], data["uploads"], data["changed"]) == ("reported", "off", False)
    assert "caller's receipt" in data["nativeAttachment"]["reason"]
    assert gw.world_data() == before


def test_a_check_calls_no_port_write(tmp_path, monkeypatch):
    gw = world(tmp_path, [saved()])

    def wrote(*_, **__):
        raise AssertionError("the check wrote to GitHub")

    for name in WRITES:
        monkeypatch.setattr(gw.raw_github, name, wrote)
    assert check(gw, PILOT)["data"]["outcome"] == "reported"


def test_an_update_s_hold_refuses_a_publish_and_not_a_check(tmp_path):
    gw = world(tmp_path, [saved()])
    place_hold(gw.data_dir, "run-1", "c" * 40)
    assert check(gw)["success"]
    publish = {"repo": REPO, "number": 7, "holder": HOLDER, "head": HEAD, "bundle": "x"}
    held = gw.call("session", "evidence-publish", publish)
    assert held["error"]["details"]["reason"] == "maintenance"


def test_the_audit_of_writes_leaves_a_check_out(tmp_path):
    gw = world(tmp_path, [saved()])
    assert check(gw, PILOT)["success"]
    publish = {"repo": REPO, "number": 7, "holder": HOLDER, "head": HEAD, "bundle": "x"}
    assert not gw.call("session", "evidence-publish", publish)["success"]
    rows = gw.call("owner", "gateway-audit", {"repo": REPO, "issue": 7})["data"]["entries"]
    published = [row for row in rows if row["command"] == "evidence-publish"]
    assert [row["success"] for row in published] == [False]


# ── The pull request, read after the artifacts ───────────────────────────


@pytest.mark.parametrize(
    ("pull", "code"),
    [
        ({"head": OLD}, "HEAD_MOVED"),
        ({"state": "closed"}, "PR_CLOSED"),
        ({"state": "merged"}, "PR_CLOSED"),
        ({"branch": "fix/other"}, "WRONG_BRANCH"),
        ({"branch": "fork:fix/ux"}, "WRONG_BRANCH"),
        ({"number": 13}, "NOT_FOUND"),
    ],
)
def test_only_the_holder_s_open_pull_request_at_the_tested_head(tmp_path, pull, code):
    assert check(world(tmp_path, [saved()], **pull), PILOT)["error"]["code"] == code


def test_a_push_during_the_check_is_caught(tmp_path, monkeypatch):
    gw = world(tmp_path, [saved()])
    read = gw.raw_github.pull_artifacts

    def then_push(repo, number):
        rows = read(repo, number)
        gw.edit_world(lambda data: data["pullRequests"][0].update(head=OLD))
        return rows

    monkeypatch.setattr(gw.raw_github, "pull_artifacts", then_push)
    result = check(gw, PILOT)
    assert result["error"]["code"] == "HEAD_MOVED"
    assert result["error"]["details"]["head"] == OLD


# ── The same checks as a publish ─────────────────────────────────────────


def test_the_claim_s_maker_holder_and_repository_are_checked(tmp_path):
    gw = world(tmp_path, [saved()])
    other = {**HOLDER, "machine": "host-ffffffff"}
    assert check(gw, holder=other)["error"]["code"] == "NOT_HOLDER"
    assert check(gw, actor_id="session@desk-b")["error"]["code"] == "CLAIM_NOT_YOURS"
    assert check(gw, repo="o/other")["error"]["code"] == "REPO_NOT_ALLOWED"
    gw.edit_world(lambda data: data["issues"][0].update(state="closed"))
    assert check(gw)["error"]["code"] == "ISSUE_CLOSED"


def test_a_call_is_a_check_or_a_publish_never_both_or_neither(tmp_path):
    gw = world(tmp_path)
    assert check(gw, bundle="some-upload")["error"]["code"] == "VALIDATION_ERROR"
    assert check(gw, expected_head=HEAD)["error"]["code"] == "VALIDATION_ERROR"
    neither = {"repo": REPO, "number": 7, "holder": HOLDER, "head": HEAD}
    result = gw.call("session", "evidence-publish", neither)
    assert result["error"]["code"] == "VALIDATION_ERROR"
    assert result["error"]["details"]["missingFields"] == ["bundle"]


@pytest.mark.parametrize(
    "changes",
    [
        {"exit_status": True},
        {"exit_status": "0"},
        {"verified": "downloaded"},
        {"video": "https://example.org/clip.mp4"},
        {"video": VIDEO + "?jwt=x"},
        {"uploaded_by": "a b"},
        {"extra": 1},
    ],
)
def test_a_malformed_receipt_is_refused(tmp_path, changes):
    result = check(world(tmp_path, [saved()]), {**PILOT, **changes})
    assert result["error"]["code"] == "VALIDATION_ERROR"


def test_no_answer_or_journal_carries_the_body_the_clip_or_another_account(tmp_path):
    artifacts = [saved(body=BODY + "a private line\n"), saved(number=9, creator=PERSON)]
    gw = world(tmp_path, artifacts)
    answers = [
        check(gw, PILOT),
        check(gw, {**PILOT, "exit_status": 1}),
        check(gw, {**PILOT, "uploaded_by": PERSON}),
    ]
    journal = "".join(p.read_text() for p in (gw.data_dir / "journal").rglob("*") if p.is_file())
    assert "evidence-publish" in journal
    for text in (json.dumps(answers), journal):
        for private in ("user-attachments", "a private line", PERSON):
            assert private not in text


# ── The App's read ───────────────────────────────────────────────────────


@pytest.fixture
def app(tmp_path, monkeypatch):
    mock = MockGitHub()
    github = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key="unused",
        bot=APP,
        data_dir=tmp_path,
        transport=httpx.MockTransport(mock),
    )
    monkeypatch.setattr(github, "token", lambda: "synthetic")
    return github, mock


def _row(number, login=APP, **changes):
    return {
        "id": number,
        "number": number,
        "name": "UI walkthrough",
        "type": "generic",
        "body": BODY,
        "creator": {"login": login, "id": 1, "type": "Bot"},
        "updated_by_actor": None,
        "commit_oid": HEAD,
        **changes,
    }


def test_the_app_lists_every_page_of_every_commit_s_artifacts_with_get_only(app):
    github, mock = app
    rows = [_row(n) for n in range(1, 101)]
    last = _row(101, updated_by_actor={"login": PERSON, "type": "User"}, commit_oid=None)

    def handler(request):
        assert request.url.params["commit_oid"] == "all"
        return httpx.Response(200, json=rows if request.url.params["page"] == "1" else [last])

    mock.routes[("GET", f"/repos/{REPO}/pulls/12/artifacts")] = handler
    found = github.pull_artifacts(REPO, 12)
    assert found[0] == saved(number=1)
    assert found[100] == saved(number=101, updatedBy=PERSON, head=None)
    assert {request.method for request in mock.requests} == {"GET"} and len(mock.requests) == 2


@pytest.mark.parametrize("status", [403, 404, 422])
def test_the_app_s_refused_read_keeps_its_status(app, status):
    github, mock = app
    route = ("GET", f"/repos/{REPO}/pulls/12/artifacts")
    mock.routes[route] = httpx.Response(status, json={"message": "no"})
    with pytest.raises(GitHubRefused) as refused:
        github.pull_artifacts(REPO, 12)
    assert refused.value.status == status


@pytest.mark.parametrize("body", [{"artifacts": []}, ["text"], [{"number": 1}], None])
def test_an_answer_the_app_cannot_read_is_not_an_empty_list(app, body):
    github, mock = app
    mock.routes[("GET", f"/repos/{REPO}/pulls/12/artifacts")] = httpx.Response(200, json=body)
    with pytest.raises(GitHubRefused) as refused:
        github.pull_artifacts(REPO, 12)
    assert refused.value.status == 0


def test_a_list_that_never_ends_is_not_read_as_whole(app):
    github, mock = app
    full = [_row(n) for n in range(100)]
    mock.routes[("GET", f"/repos/{REPO}/pulls/12/artifacts")] = lambda _: httpx.Response(
        200, json=full
    )
    with pytest.raises(GitHubRefused) as refused:
        github.pull_artifacts(REPO, 12)
    assert refused.value.status == 0
