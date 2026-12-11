"""What the gateway's jobs cannot show: which route serves what, the owner's override, the
write budget, GitHub outages, the refusals a fixture cannot produce, and the journal."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from botcore.context import ExecutionContext
from conftest import REPO_ROOT

from botcore_factory.gateway import ROUTES, GatewayConfig, build_gateway_host
from botcore_factory.gateway.github import FakeGitHub
from botcore_factory.gateway.harness import apply_fixture, call
from botcore_factory.gateway.state import GatewayState, read_journal

FIXTURES = REPO_ROOT / "docs/features/active/factory-gateway/scenarios/fixtures"
REPO = "example-org/example-repo"
HOLDER = {"branch": "fix/parser", "machine": "workstation"}
IN_PROGRESS_LABEL = "status:in-progress"
PR47_HEAD = "6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c"
PR44_HEAD = "c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"


def fixture(name: str = "gateway", **overrides) -> dict:
    data = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    if name != "gateway":
        data.update(json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8")))
    data.update(overrides)
    return data


class Run:
    def __init__(self, directory: Path, data: dict) -> None:
        self.directory = directory
        assert apply_fixture(directory, {"fixture": data}).success

    def __call__(self, route: str, command: str, **arguments):
        return call(command, arguments, self.directory, route)

    def github(self) -> dict:
        return json.loads((self.directory / "github.json").read_text(encoding="utf-8"))

    def edit(self, change) -> None:
        data = self.github()
        change(data)
        (self.directory / "github.json").write_text(json.dumps(data), encoding="utf-8")


@pytest.fixture
def run(tmp_path):
    def make(name: str = "gateway", **overrides) -> Run:
        return Run(tmp_path / "run", fixture(name, **overrides))

    return make


def drop_first_label_write(github, monkeypatch) -> None:
    """Make the first of ``github``'s label writes fail as an outage that may have been sent."""
    from botcore_factory.gateway.github import GitHubUnavailable

    failed = {"once": False}
    for name in ("add_labels", "remove_label"):
        real = getattr(github, name)

        def drop_once(repo, number, labels, real=real):
            if not failed["once"]:
                failed["once"] = True
                raise GitHubUnavailable("label write dropped", sent=True)
            return real(repo, number, labels)

        monkeypatch.setattr(github, name, drop_once)


# ── Routes ──────────────────────────────────────────────────────────────


def test_each_host_serves_exactly_its_route_s_commands(run, tmp_path):
    run()
    from botcore_factory.gateway.harness import host_for

    for route, commands in ROUTES.items():
        host = host_for(tmp_path / "run", route)
        assert host.name == f"gateway-{route}"
        assert host.list_command_names() == sorted(commands)
        assert host.context.profile == "remote-caller"


@pytest.mark.parametrize("command", ["pr-merge", "verification-record", "branch-push", "pr-open"])
def test_the_foreman_can_land_nothing(run, command):
    result = run()("foreman", command, repo=REPO)
    assert result.error.code == "COMMAND_NOT_FOUND"


def test_a_session_claims_and_releases_and_writes_nothing_else(run):
    gateway = run()
    assert "issue-comment" not in ROUTES["session"]
    assert gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    released = gateway(
        "session", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="done"
    )
    assert released.success and released.data["changed"] is True


def edit_at_first_label_write(monkeypatch, number: int, change) -> None:
    """Apply ``change`` to issue ``number``'s labels on the fake just before the first label
    write of any kind lands, after every read the command made."""
    done = {"once": False}
    for name in ("set_labels", "add_labels", "remove_label"):
        real = getattr(FakeGitHub, name)

        def write(self, repo, target, labels, real=real):
            if not done["once"]:
                done["once"] = True
                with self._write(repo) as data:
                    issue = self._issue(data, number)
                    issue["labels"] = change(issue["labels"])
            return real(self, repo, target, labels)

        monkeypatch.setattr(FakeGitHub, name, write)


@pytest.mark.parametrize("command", ["issue-claim", "issue-release", "pr-merge", "issue-label"])
def test_claim_and_release_write_only_the_status_labels_they_change(run, monkeypatch, command):
    """A label removed or added on GitHub after the command read the issue and before its
    write stays as GitHub has it: the command writes only the status labels it swaps. A cell's
    claim at cell-register is the issue-label call."""
    gateway = run()
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 103)["labels"].append(
            "intake:accepted"
        )
    )
    holder = {"branch": "fix/perf", "machine": "workstation"}
    if command in ("issue-release", "pr-merge"):
        assert gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder).success
    if command == "pr-merge":
        gateway.edit(
            lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(
                branch="fix/perf", closes=[103]
            )
        )
        assert gateway(
            "lane", "verification-record", repo=REPO, head=PR44_HEAD, result="passed", summary="ok"
        ).success

    edit_at_first_label_write(
        monkeypatch,
        103,
        lambda labels: [x for x in labels if x != "intake:accepted"] + ["priority:p1"],
    )
    if command == "issue-label":
        result = gateway(
            "foreman",
            "issue-label",
            repo=REPO,
            number=103,
            add=[IN_PROGRESS_LABEL],
            remove=["status:triage"],
        )
    elif command == "issue-claim":
        result = gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder)
    elif command == "issue-release":
        result = gateway(
            "lane", "issue-release", repo=REPO, number=103, holder=holder, reason="done"
        )
    else:
        result = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert result.success, result.error

    labels = next(i for i in gateway.github()["issues"] if i["number"] == 103)["labels"]
    assert "intake:accepted" not in labels
    assert "priority:p1" in labels
    assert (IN_PROGRESS_LABEL in labels) is (command in ("issue-claim", "issue-label"))
    if command == "issue-label":
        # The answer is the labels as GitHub holds them after the write, the other edit included.
        assert sorted(result.data["labels"]) == sorted(labels)


def test_an_interrupted_claim_or_release_is_finished_by_its_retry(run, monkeypatch):
    """A claim or release writes its status labels one at a time. An outage after the first
    write leaves status:in-progress where a retry finds it, and the retry ends with one status."""
    gateway = run()
    holder = {"branch": "fix/perf", "machine": "workstation"}

    def statuses() -> list[str]:
        issue = next(i for i in gateway.github()["issues"] if i["number"] == 103)
        return sorted(x for x in issue["labels"] if x.startswith("status:"))

    # Claim: status:in-progress is added, then the removal of status:triage is dropped.
    drop_label_write(FakeGitHub, monkeypatch, "remove_label")
    claimed = gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder)
    assert claimed.error.code == "GITHUB_UNAVAILABLE"
    assert statuses() == [IN_PROGRESS_LABEL, "status:triage"]
    monkeypatch.undo()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder).success
    assert statuses() == [IN_PROGRESS_LABEL]

    # Release with a second status added while held: status:triage is restored, the removal of
    # status:blocked goes through, and the removal of status:in-progress, last, is dropped.
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 103)["labels"].append(
            "status:blocked"
        )
    )
    drop_label_write(FakeGitHub, monkeypatch, "remove_label", skip=1)
    released = gateway("lane", "issue-release", repo=REPO, number=103, holder=holder, reason="done")
    assert released.error.code == "GITHUB_UNAVAILABLE"
    assert IN_PROGRESS_LABEL in statuses()
    monkeypatch.undo()
    retried = gateway("lane", "issue-release", repo=REPO, number=103, holder=holder, reason="done")
    assert retried.success and retried.data["changed"] is True
    assert statuses() == ["status:triage"]
    assert retried.data["record"]["label"] == "status:triage"


def drop_label_write(target, monkeypatch, name: str, skip: int = 0) -> None:
    """Make call ``skip + 1`` of ``target.name`` fail as an outage that may have been sent."""
    from botcore_factory.gateway.github import GitHubUnavailable

    real = getattr(target, name)
    calls = {"n": 0}

    def drop(self, repo, number, labels):
        calls["n"] += 1
        if calls["n"] == skip + 1:
            raise GitHubUnavailable("label write dropped", sent=True)
        return real(self, repo, number, labels)

    monkeypatch.setattr(target, name, drop)


def test_only_the_owner_may_release_by_force(run):
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    other = {"branch": "fix/other", "machine": "laptop"}
    lane = gateway(
        "lane", "issue-release", repo=REPO, number=101, holder=other, reason="x", force=True
    )
    assert lane.error.code == "VALIDATION_ERROR" and "force" in lane.error.message
    owner = gateway(
        "owner", "issue-release", repo=REPO, number=101, holder=other, reason="stuck", force=True
    )
    assert owner.success and owner.data["changed"] is True
    assert gateway("owner", "claim-list", repo=REPO).data["claims"] == []


def test_a_host_refuses_any_profile_but_remote_caller(tmp_path):
    with pytest.raises(ValueError, match="remote-caller"):
        build_gateway_host(
            "lane",
            ExecutionContext(tmp_path, profile="trusted-local"),
            github=None,
            config=GatewayConfig(
                bot="b", owner="o", ownerEmails=["o@example.com"], repositories=[REPO]
            ),
            state=GatewayState(tmp_path),
        )


# ── Budgets, outages and refusals no fixture produces ───────────────────


def test_writes_beyond_the_hourly_budget_are_refused(run):
    gateway = run(writesPerHour={"lane": 2})
    for key in ("a", "b"):
        assert gateway(
            "lane", "issue-comment", repo=REPO, number=101, body=key, dedupe_key=key
        ).success
    refused = gateway("lane", "issue-comment", repo=REPO, number=101, body="c", dedupe_key="c")
    assert refused.error.code == "WRITE_BUDGET_EXCEEDED"
    assert "loop" in refused.error.suggestion
    # A retry of a write already made costs nothing and still answers.
    assert gateway("lane", "issue-comment", repo=REPO, number=101, body="a", dedupe_key="a").success


def test_a_github_outage_is_retryable_and_writes_nothing(run):
    gateway = run(githubUnavailable=True)
    result = gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert result.error.code == "GITHUB_UNAVAILABLE" and result.error.retryable is True


@pytest.mark.parametrize(
    "command,arguments,method",
    [
        ("issue-create", {"title": "Flaky", "body": "B"}, "create_issue"),
        ("issue-comment", {"number": 101, "body": "Again"}, "add_comment"),
    ],
)
@pytest.mark.parametrize("dedupe_key", [None, "k-1"])
def test_an_unanswered_write_is_retryable_only_with_a_dedupe_key(
    run, monkeypatch, command, arguments, method, dedupe_key
):
    """#2850: GitHub may have made a write it did not answer. With a dedupe_key a repeat finds
    it; without one a repeat makes it twice, so that answer says to look first."""
    from botcore_factory.gateway.github import GitHubUnavailable

    def lost(self, *args, **kwargs):
        raise GitHubUnavailable("POST /repos/x answered 502")

    monkeypatch.setattr(FakeGitHub, method, lost)
    gateway = run()
    keyed = {"dedupe_key": dedupe_key} if dedupe_key else {}
    result = gateway("foreman", command, repo=REPO, **arguments, **keyed)
    assert result.error.code == "GITHUB_UNAVAILABLE"
    assert result.error.retryable is bool(dedupe_key)
    if dedupe_key:
        assert "safe to repeat" in result.error.suggestion
    else:
        assert "Do not repeat the call blindly" in result.error.suggestion
        assert "dedupe_key" in result.error.suggestion


@pytest.mark.parametrize("method", ["create_issue", "add_comment"])
def test_an_unkeyed_write_github_cannot_have_made_stays_retryable(run, monkeypatch, method):
    """A rate limit or a connection that never opened: nothing was written, so retry."""
    from botcore_factory.gateway.github import GitHubUnavailable

    def limited(self, *args, **kwargs):
        raise GitHubUnavailable("POST /repos/x answered 429", sent=False)

    monkeypatch.setattr(FakeGitHub, method, limited)
    gateway = run()
    command, arguments = (
        ("issue-create", {"title": "Flaky", "body": "B"})
        if method == "create_issue"
        else ("issue-comment", {"number": 101, "body": "Again"})
    )
    result = gateway("foreman", command, repo=REPO, **arguments)
    assert result.error.code == "GITHUB_UNAVAILABLE" and result.error.retryable is True


def test_an_unanswered_filing_with_a_parent_says_how_to_attach_what_it_finds(run, monkeypatch):
    from botcore_factory.gateway.github import GitHubUnavailable

    attached = []

    def lost(self, *args, **kwargs):
        raise GitHubUnavailable("POST /repos/x answered 502")

    monkeypatch.setattr(FakeGitHub, "create_issue", lost)
    monkeypatch.setattr(FakeGitHub, "add_sub_issue", lambda self, *a: attached.append(a))
    gateway = run()
    result = gateway("foreman", "issue-create", repo=REPO, title="Part one", body="B", parent=101)
    assert result.error.code == "GITHUB_UNAVAILABLE" and result.error.retryable is False
    assert "issue-set" in result.error.suggestion and "parent 101" in result.error.suggestion
    assert "gh issue list" in result.error.suggestion
    assert result.error.details == {"title": "Part one", "search": 'in:title "Part one"'}
    assert attached == []  # The attach never ran.


@pytest.mark.parametrize(
    ("title", "phrase"),
    [
        ("Part one", 'in:title "Part one"'),
        # A double quote, which GitHub's search cannot escape in a phrase, becomes a space.
        ('It\'s $(touch x) `id` "done"', 'in:title "It\'s $(touch x) `id`  done "'),
        ("Team’s release", 'in:title "Team’s release"'),
        ("Part\nof it", 'in:title "Part of it"'),
    ],
)
def test_an_unanswered_filing_s_title_is_never_in_a_command_line(run, monkeypatch, title, phrase):
    """No quoting is safe in every shell an agent pastes into, so the search is a detail to pass
    as one argument, and the suggestion holds no part of the title (#2907)."""
    from botcore_factory.gateway.github import GitHubUnavailable

    def lost(self, *args, **kwargs):
        raise GitHubUnavailable("POST /repos/x answered 502")

    monkeypatch.setattr(FakeGitHub, "create_issue", lost)
    result = run()("foreman", "issue-create", repo=REPO, title=title, body="B")
    assert result.error.details == {"title": title, "search": phrase}
    suggestion = result.error.suggestion
    assert f"gh issue list --repo {REPO} --state open --search" in suggestion
    assert "details.search" in suggestion and title.split()[0] not in suggestion


def test_merge_refuses_a_check_main_does_not_require(run):
    gateway = run(requiredCheck={"name": "ci-ok", "requiredOnMain": False})
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert result.error.code == "CHECK_NOT_REQUIRED"


def test_merge_refuses_a_conflict(run):
    gateway = run()
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 47).update(
            mergeable="CONFLICTING"
        )
    )
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    assert (
        gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).error.code
        == "NOT_MERGEABLE"
    )


def test_a_failed_validation_does_not_allow_a_merge(run):
    gateway = run()
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="failed", summary="red"
    ).success
    assert (
        gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).error.code
        == "VALIDATION_MISSING"
    )


def test_a_clean_green_pull_request_merges_at_once_and_frees_its_claims(run, tmp_path):
    gateway = run()
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(branch="fix/perf")
    )
    holder = {"branch": "fix/perf", "machine": "workstation"}
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder).success

    def makers() -> dict:
        return GatewayState(tmp_path / "run" / "state").get("claimMakers")

    assert f"{REPO}#103" in makers()
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(closes=[103])
    )
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR44_HEAD, result="passed", summary="ok"
    ).success
    merged = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert merged.data == {"state": "merged", "autoMerge": False, "changed": True}
    assert gateway("lane", "pr-status", repo=REPO, number=44).data["state"] == "merged"
    assert gateway("lane", "claim-list", repo=REPO).data["claims"] == []
    assert makers() == {}  # the private record of who made it goes too
    issue = gateway("lane", "issue-get", repo=REPO, number=103).data
    assert issue["state"] == "closed"
    assert "status:in-progress" not in issue["labels"]
    assert "status:planned" not in issue["labels"]
    assert "claim" not in issue
    # With no method configured the gateway merges with a merge commit, keeping every author.
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeMethod"] == "merge"


def test_issue_release_clears_leftover_in_progress_label_on_closed_and_open_issues(run):
    """lushly-dev/afd#1810: when the claim comment is already released but status:in-progress
    remains on the issue, issue-release removes it instead of answering changed: false."""
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    # Release comment posted, issue closed, but status:in-progress left behind.
    assert gateway(
        "lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="merged"
    ).success
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 101).update(
            state="closed", labels=["area:core", "status:in-progress"]
        )
    )
    cleaned = gateway("lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="clean")
    assert cleaned.success and cleaned.data == {
        "released": True,
        "changed": True,
        "record": {"label": None},
    }
    assert gateway("lane", "issue-get", repo=REPO, number=101).data["labels"] == ["area:core"]
    again = gateway("lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="clean")
    assert again.success and again.data == {
        "released": True,
        "changed": False,
        "record": {"label": None},
    }

    # On an open issue with leftover status:in-progress after release, restore status:planned.
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 101).update(
            state="open", labels=["area:core", "status:in-progress"]
        )
    )
    restored = gateway("lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="open")
    assert restored.success and restored.data == {
        "released": True,
        "changed": True,
        "record": {"label": "status:planned"},
    }
    assert gateway("lane", "issue-get", repo=REPO, number=101).data["labels"] == [
        "area:core",
        "status:planned",
    ]


def test_issue_release_on_claimed_closed_issue_drops_in_progress_without_adding_planned(run):
    """When a PR merges asynchronously (auto-merge or merge queue) and GitHub closes the issue,
    releasing the claim drops status:in-progress and never re-adds status:planned."""
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 101).update(state="closed")
    )
    released = gateway("lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="done")
    assert released.success and released.data == {
        "released": True,
        "changed": True,
        "record": {"label": None},
    }
    assert gateway("lane", "issue-get", repo=REPO, number=101).data["labels"] == ["area:core"]


def test_owner_force_release_clears_leftover_in_progress_from_another_holder(run):
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    assert gateway(
        "lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason="merged"
    ).success
    gateway.edit(
        lambda d: next(i for i in d["issues"] if i["number"] == 101).update(
            state="closed", labels=["area:core", "status:in-progress"]
        )
    )
    other = {"branch": "fix/other", "machine": "laptop"}
    cleaned = gateway(
        "owner", "issue-release", repo=REPO, number=101, holder=other, reason="cleanup", force=True
    )
    assert cleaned.success and cleaned.data["changed"] is True
    assert gateway("owner", "issue-get", repo=REPO, number=101).data["labels"] == ["area:core"]
    # Once clean, force-releasing an already-released issue by another holder is NOT_CLAIMED.
    refused = gateway(
        "owner", "issue-release", repo=REPO, number=101, holder=other, reason="cleanup", force=True
    )
    assert refused.error.code == "NOT_CLAIMED"


def test_enqueue_already_merged_clears_claim_and_in_progress_label(run, monkeypatch):
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(
            branch="fix/perf", closes=[101]
        )
    )
    holder = {"branch": "fix/perf", "machine": "workstation"}
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=holder).success

    def merged_at_once(self, repo, number, head):
        with self._write(repo) as data:
            self._pull(data, number).update(state="merged", mergedAt=data.get("now"))
            self._issue(data, 101)["state"] = "closed"
        return {"state": "MERGED", "position": 1}

    monkeypatch.setattr(FakeGitHub, "enqueue_pull", merged_at_once)
    merged = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert merged.data == {"state": "merged", "autoMerge": False, "changed": True}
    issue = gateway("lane", "issue-get", repo=REPO, number=101).data
    assert issue["state"] == "closed" and issue["labels"] == ["area:core"]
    assert "claim" not in issue


def test_pr_merge_retry_finishes_label_cleanup_after_transient_label_failure(run, monkeypatch):
    """If the label write fails after merge_pull and add_comment succeed, retrying pr-merge
    clears the leftover status:in-progress label instead of answering changed: false."""
    from botcore_factory.gateway.github import GitHubUnavailable

    gateway = run()
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(
            branch="fix/perf", closes=[103]
        )
    )
    holder = {"branch": "fix/perf", "machine": "workstation"}
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder).success
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR44_HEAD, result="passed", summary="ok"
    ).success

    real_remove_label = FakeGitHub.remove_label

    def fail_once(self, repo, number, label):
        raise GitHubUnavailable("503 while clearing labels")

    monkeypatch.setattr(FakeGitHub, "remove_label", fail_once)
    first = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert first.error.code == "GITHUB_UNAVAILABLE" and first.error.retryable is True
    # Merge and release comment landed, but status:in-progress is still on the closed issue.
    partial = gateway("lane", "issue-get", repo=REPO, number=103).data
    assert partial["state"] == "closed" and "status:in-progress" in partial["labels"]

    monkeypatch.setattr(FakeGitHub, "remove_label", real_remove_label)
    retried = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert retried.success and retried.data == {
        "state": "merged",
        "autoMerge": False,
        "changed": True,
    }
    cleaned = gateway("lane", "issue-get", repo=REPO, number=103).data
    assert "status:in-progress" not in cleaned["labels"]
    assert "status:planned" not in cleaned["labels"]
    # A second retry once clean changes nothing.
    again = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert again.success and again.data == {"state": "merged", "autoMerge": False, "changed": False}


def test_a_repository_configured_for_squash_is_squash_merged(run):
    gateway = run(mergeMethods={REPO: "squash"})
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR44_HEAD, result="passed", summary="ok"
    ).success
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeMethod"] == "squash"


AGENT_HEAD = "e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6"


def test_a_session_hands_its_branch_to_the_lane_and_pushes_nothing_else(run):
    gateway = run()
    head = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    queued = gateway(
        "session",
        "branch-push",
        repo=REPO,
        ref="refs/factory/queue/fix/tokens",
        head=head,
        bundle="bundle-9",
    )
    assert queued.success and queued.data["changed"] is True
    branch = gateway(
        "session",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/tokens",
        head=head,
        bundle="bundle-9",
    )
    assert branch.error.code == "REF_NOT_ALLOWED" and "refs/factory/queue" in branch.error.message
    assert "pr-merge" not in ROUTES["session"] and "pr-open" not in ROUTES["session"]


@pytest.mark.parametrize("route", ["cell", "session", "lane", "owner"])
def test_no_route_pushes_a_commit_an_agent_authored(run, route):
    gateway = run()
    ref = "refs/factory/queue/fix/agent"
    result = gateway(
        route, "branch-push", repo=REPO, ref=ref, head=AGENT_HEAD, bundle="bundle-agent"
    )
    assert result.error.code == "COMMIT_AUTHOR_NOT_OWNER"
    assert "noreply@anthropic.com" in result.error.message
    assert "Assisted-by" in result.error.suggestion
    assert ref not in gateway.github()["refs"]


def test_commits_already_on_main_are_not_the_push_s_to_credit(run):
    # A bundle carries main's history, others' merged work included; only new commits count.
    gateway = run(mainHistory=[AGENT_HEAD])
    result = gateway(
        "cell",
        "branch-push",
        repo=REPO,
        ref="refs/factory/queue/fix/agent",
        head=AGENT_HEAD,
        bundle="bundle-agent",
    )
    assert result.success


def test_an_agent_commit_on_another_branch_is_still_refused(run):
    # Being on some branch or queue ref is not being merged: it would land with this push.
    gateway = run()
    gateway.edit(lambda d: d["refs"].update({"refs/heads/elsewhere": AGENT_HEAD}))
    result = gateway(
        "cell",
        "branch-push",
        repo=REPO,
        ref="refs/factory/queue/fix/agent",
        head=AGENT_HEAD,
        bundle="bundle-agent",
    )
    assert result.error.code == "COMMIT_AUTHOR_NOT_OWNER"


@pytest.mark.parametrize(
    "upload",
    [
        {"heads": [AGENT_HEAD], "expiresAt": "2030-02-03T11:00:00Z"},
        {"heads": [AGENT_HEAD], "expiresAt": "2030-02-03T11:00:00Z", "commits": []},
    ],
    ids=["no commit list", "commit list without the head"],
)
def test_an_upload_that_does_not_list_its_commits_pushes_nothing(run, upload):
    gateway = run(uploads={"bundle-x": upload})
    ref = "refs/factory/queue/fix/agent"
    result = gateway("cell", "branch-push", repo=REPO, ref=ref, head=AGENT_HEAD, bundle="bundle-x")
    assert result.error.code == "UPLOAD_INCOMPLETE"
    assert ref not in gateway.github()["refs"]


def test_an_upload_for_another_repository_cannot_be_pushed(run):
    upload = {
        "heads": [AGENT_HEAD],
        "commits": [{"sha": AGENT_HEAD, "authorEmail": "owner@example.com"}],
        "repo": "example-org/other",
        "expiresAt": "2030-02-03T11:00:00Z",
    }
    result = run(uploads={"bundle-x": upload})(
        "cell",
        "branch-push",
        repo=REPO,
        ref="refs/factory/queue/fix/x",
        head=AGENT_HEAD,
        bundle="bundle-x",
    )
    assert result.error.code == "UPLOAD_NOT_FOUND" and "example-org/other" in result.error.message


def test_owner_emails_match_without_regard_to_case(run):
    gateway = run(ownerEmails=["Owner@Example.com"])
    result = gateway(
        "cell",
        "branch-push",
        repo=REPO,
        ref="refs/factory/queue/fix/tokens",
        head="d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3",
        bundle="bundle-9",
    )
    assert result.success


def test_auto_merge_is_queued_by_the_repository_s_method(run):
    gateway = run(mergeMethods={REPO: "squash"})
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    queued = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert queued.data["state"] == "queued"
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert pull["autoMergeMethod"] == "squash"


def test_a_head_that_moves_as_auto_merge_is_set_is_head_moved(run, monkeypatch):
    from botcore_factory.gateway.github import HeadMoved

    def moved(self, repo, number, head, method):
        raise HeadMoved("9" * 40)

    monkeypatch.setattr(FakeGitHub, "enable_auto_merge", moved)
    gateway = run()
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert result.error.code == "HEAD_MOVED" and result.error.details["head"] == "9" * 40


def test_a_pull_request_github_finds_clean_on_auto_merge_merges_at_once(run, monkeypatch):
    from botcore_factory.gateway.github import AlreadyMergeable

    def clean(self, repo, number, head, method):
        raise AlreadyMergeable()

    monkeypatch.setattr(FakeGitHub, "enable_auto_merge", clean)
    gateway = run()
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert result.data == {"state": "merged", "autoMerge": False, "changed": True}


@pytest.mark.parametrize("branch", ["fix/../../../pulls/1", "fix/x#y", "fix/100%", "a b"])
def test_pr_open_refuses_a_branch_that_is_not_a_branch_name(run, branch):
    result = run()("lane", "pr-open", repo=REPO, branch=branch, title="T", body="B", closes=[])
    assert result.error.code == "REF_NOT_ALLOWED"


@pytest.mark.parametrize(("number", "head"), [(44, PR44_HEAD), (47, PR47_HEAD)])
def test_a_merge_method_the_repository_refuses_is_a_refusal(run, number, head):
    gateway = run(allowedMergeMethods=["squash"])
    assert gateway(
        "lane", "verification-record", repo=REPO, head=head, result="passed", summary="ok"
    ).success
    result = gateway("lane", "pr-merge", repo=REPO, number=number, head=head)
    assert result.error.code == "MERGE_METHOD_NOT_ALLOWED"
    assert "mergeMethods" in result.error.suggestion
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == number)
    assert pull["state"] != "merged" and not pull.get("autoMerge")


def test_merge_methods_name_only_served_repositories():
    with pytest.raises(ValueError, match="does not serve"):
        GatewayConfig.model_validate(
            {
                "bot": "b",
                "owner": "o",
                "ownerEmails": ["o@example.com"],
                "repositories": [REPO],
                "mergeMethods": {"example-org/typo": "squash"},
            }
        )


def test_a_configuration_without_owner_emails_is_refused():
    with pytest.raises(ValueError, match="ownerEmails"):
        GatewayConfig.model_validate({"bot": "b", "owner": "o", "repositories": [REPO]})


def test_a_non_fast_forward_push_to_a_branch_people_see_is_refused(run):
    gateway = run()
    result = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/parser",
        head="d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3",
        bundle="bundle-7",
    )
    assert (
        result.error.code == "NOT_FAST_FORWARD" and "merge main" in result.error.suggestion.lower()
    )


def test_an_expired_or_unknown_upload_is_refused(run):
    gateway = run()
    result = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/x",
        head="d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3",
        bundle="bundle-0",
    )
    assert result.error.code == "UPLOAD_NOT_FOUND" and "/uploads" in result.error.suggestion


def test_a_short_sha_is_refused_by_the_input_schema(run):
    result = run()("lane", "pr-merge", repo=REPO, number=47, head="6b7c8d9")
    assert (
        result.error.code == "VALIDATION_ERROR"
        and result.error.details["invalidFields"][0]["field"] == "head"
    )


def test_only_allowed_variables_are_set_and_the_old_value_returned(run):
    gateway = run()
    refused = gateway("foreman", "variable-set", repo=REPO, name="NPM_TOKEN", value="x")
    assert refused.error.code == "VARIABLE_NOT_ALLOWED"
    first = gateway("foreman", "variable-set", repo=REPO, name="FACTORY_LANE_HOST", value="mini")
    again = gateway("foreman", "variable-set", repo=REPO, name="FACTORY_LANE_HOST", value="random")
    assert first.data["previous"] is None and again.data["previous"] == "mini"


@pytest.mark.parametrize(
    "secret",
    [
        "ghp_" + "a" * 36,
        # A stateless installation token: a JWT of about 520 characters with dots and dashes.
        "ghs_1234567_eyJ" + "A" * 60 + ".eyJ" + "b_" * 150 + "." + "c-d" * 45,
        "AKIA" + "B" * 16,
        "-----BEGIN RSA PRIVATE KEY-----",
    ],
)
def test_built_in_secret_rules_refuse_before_any_write(run, secret, tmp_path):
    gateway = run()
    before = gateway.github()
    result = gateway("lane", "issue-create", repo=REPO, title="Flaky", body=f"log {secret}")
    assert result.error.code == "SECRET_IN_BODY" and secret not in result.error.message
    assert gateway.github() == before
    # The refusal is journaled for the audit, without the body that held the secret.
    [entry] = read_journal(tmp_path / "run" / "state" / "journal")
    assert entry.command == "issue-create"
    assert entry.input == {"repo": REPO}
    assert entry.result == {"success": False, "error": {"code": "SECRET_IN_BODY"}}
    assert entry.actor.id == "lane@workstation"
    assert secret not in json.dumps(entry.input) + json.dumps(entry.result)


def test_the_github_token_rule_stays_fast_on_a_long_run_with_no_dots():
    # Unbounded ghs_ segments made Python retry the branch from every ghs_ to the end of the
    # run, so the time grew with the square of the length: 1.5 to 10 s for 64 KiB, the
    # gateway's default bodyMaxBytes, and 16 times that for this 256 KiB. Bounded, it takes
    # milliseconds, so a second is a wide margin for a loaded machine and none for a fast one.
    import re
    import time

    from botcore_factory.gateway.secrets import BUILT_IN_RULES

    rule = re.compile(BUILT_IN_RULES["github-token"])
    text = "ghs_-" * 52428
    started = time.perf_counter()
    assert rule.search(text) is None
    assert time.perf_counter() - started < 1.0


def test_an_identifier_with_a_token_prefix_and_no_dots_is_not_a_secret(run):
    # The stateless-token branch asks for a JWT's two dots, so prose naming a ghp_ identifier
    # with dashes still posts.
    gateway = run()
    body = "see ghp_build-and-release-notes-for-the-gateway-example."
    result = gateway("lane", "issue-create", repo=REPO, title="Notes", body=body)
    assert result.success, result.error


# ── Claims between commands ─────────────────────────────────────────────


def test_the_holder_renews_and_a_lapsed_holder_cannot_finish(run):
    gateway = run("stale-claim")
    renewed = gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    again = gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert (
        renewed.data["claims"][0]["renewed"] is False and again.data["claims"][0]["renewed"] is True
    )


def test_a_legacy_claim_written_after_the_cutover_began_is_not_honoured(run):
    data = fixture("restart")
    for comment in data["claimComments"]:
        if comment["number"] == 104:
            comment["at"] = "2030-02-03T08:30:00Z"  # After cutover.from.
    gateway = Run(run().directory, data)
    numbers = [row["number"] for row in gateway("foreman", "claim-list", repo=REPO).data["claims"]]
    assert numbers == [101, 102]


def test_no_legacy_claim_counts_after_the_cutover_window(run):
    data = fixture("restart")
    data["cutover"] = {**data["cutover"], "legacyUntil": "2030-02-03T09:00:00Z"}
    gateway = Run(run().directory, data)
    numbers = [row["number"] for row in gateway("foreman", "claim-list", repo=REPO).data["claims"]]
    assert numbers == [101, 102]


# ── The journal ─────────────────────────────────────────────────────────


def test_every_call_is_journaled_with_the_route_s_actor(run, tmp_path):
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    refused = gateway("lane", "issue-claim", repo=REPO, numbers=[99], holder=HOLDER)
    assert refused.error.code == "ISSUE_CLOSED"
    entries = read_journal(tmp_path / "run" / "state" / "journal")
    assert [(e.command, e.result["success"]) for e in entries] == [
        ("issue-claim", True),
        ("issue-claim", False),
    ]
    assert entries[0].actor.kind == "service" and entries[0].actor.id == "lane@workstation"
    assert entries[0].timestamp.startswith("2030-02-03T10:00:00")  # The fixture's clock.
    audit = gateway("owner", "gateway-audit", repo=REPO, issue=101).data["entries"]
    assert [row["command"] for row in audit] == ["issue-claim"]


def test_the_fake_never_writes_as_anyone_but_the_bot(run):
    gateway = run()
    gateway("lane", "issue-comment", repo=REPO, number=101, body="hello")
    comments = next(i for i in gateway.github()["issues"] if i["number"] == 101)["comments"]
    assert comments[-1]["author"] == "example-factory[bot]"
    assert FakeGitHub  # The port's only adapter until G0's App client.


def test_the_audit_traces_live_writes_to_a_pull_request_and_its_head(run):
    gateway = run()
    head = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    pushed = gateway(
        "lane", "branch-push", repo=REPO, ref="refs/heads/fix/tokens", head=head, bundle="bundle-7"
    )
    assert pushed.success
    opened = gateway(
        "lane", "pr-open", repo=REPO, branch="fix/tokens", title="T", body="B", closes=[102]
    )
    number = opened.data["number"]
    assert gateway(
        "lane", "verification-record", repo=REPO, head=head, result="passed", summary="ok"
    ).success
    rows = gateway("owner", "gateway-audit", repo=REPO, pr=number).data["entries"]
    assert [row["command"] for row in rows] == ["pr-open", "verification-record"]
    assert all(row["actor"] == {"kind": "service", "id": "lane@workstation"} for row in rows)
    # The lane pushed fix/tokens; a push by anyone else to the bot's open pull request shows.
    gateway.edit(lambda d: d["refs"].update({"refs/heads/fix/tokens": "e" * 40}))
    outside = gateway("owner", "gateway-audit", repo=REPO, pr=number).data["outside"]
    assert outside == [{"kind": "pushed", "target": f"pr#{number}"}]


def test_pure_reads_stay_out_of_the_journal(run, tmp_path):
    """lushly-dev/afd#2413: pure reads and polling commands are excluded from the journal."""
    gateway = run()
    assert gateway("owner", "gateway-status").success
    assert gateway("owner", "issue-get", repo=REPO, number=101).success
    assert gateway("owner", "gateway-audit", repo=REPO).success
    assert gateway("owner", "gateway-wait", repo=REPO, consumer="c1", timeout_ms=0).success
    assert read_journal(tmp_path / "run" / "state" / "journal") == []


def test_journal_prunes_old_days_at_start_and_rollover(tmp_path):
    """lushly-dev/afd#2413: journal.keepDays prunes older UTC day files at start and rollover."""
    import asyncio
    from datetime import UTC, datetime

    from afd.core.journal import JournalContextDigest, JournalRecord

    from botcore_factory.gateway.state import DailyJournalSink, journal_size, prune_journal

    journal_dir = tmp_path / "journal"
    journal_dir.mkdir()
    for day in ("2030-01-01", "2030-01-02", "2030-01-03", "2030-01-04", "notes"):
        (journal_dir / f"{day}.jsonl").write_text("", encoding="utf-8")

    # keep_days=0 disables pruning.
    assert prune_journal(journal_dir, 0, now=datetime(2030, 1, 5, tzinfo=UTC)) == []
    assert (journal_dir / "2030-01-01.jsonl").exists()

    now = [datetime(2030, 1, 4, 12, 0, tzinfo=UTC)]
    sink = DailyJournalSink(journal_dir, keep_days=2, clock=lambda: now[0])
    # At start on 2030-01-04 with keep_days=2, 2030-01-03 and 2030-01-04 remain; non-date untouched.
    assert sorted(p.stem for p in journal_dir.glob("*.jsonl")) == [
        "2030-01-03",
        "2030-01-04",
        "notes",
    ]
    assert journal_size(journal_dir)[1] == "2030-01-03"

    # Rollover to 2030-01-05 prunes 2030-01-03 when writing the new day's first entry.
    now[0] = datetime(2030, 1, 5, 0, 5, tzinfo=UTC)
    record = JournalRecord(
        timestamp="2030-01-05T00:05:00Z",
        command="issue-claim",
        input={"repo": REPO, "numbers": [101]},
        context_digest=JournalContextDigest(hash="sha256:" + "0" * 64),
        result={"success": True},
        duration_ms=1.0,
    )
    asyncio.run(sink.append(record))
    assert sorted(p.stem for p in journal_dir.glob("*.jsonl")) == [
        "2030-01-04",
        "2030-01-05",
        "notes",
    ]


def test_read_journal_since_skips_older_day_files(tmp_path):
    """lushly-dev/afd#2413: read_journal(since=...) skips reading day files before since's date."""
    import asyncio
    from datetime import UTC, datetime

    from afd.core.journal import JournalContextDigest, JournalRecord

    from botcore_factory.gateway.state import DailyJournalSink

    journal_dir = tmp_path / "journal"
    journal_dir.mkdir()
    # Corrupt older day file: if read_journal opened it, parse_journal would raise ValueError.
    (journal_dir / "2030-01-01.jsonl").write_text("{not valid json}\n", encoding="utf-8")
    sink = DailyJournalSink(
        journal_dir, keep_days=0, clock=lambda: datetime(2030, 1, 5, 10, 0, tzinfo=UTC)
    )
    asyncio.run(
        sink.append(
            JournalRecord(
                timestamp="2030-01-05T10:00:00Z",
                command="issue-claim",
                input={"repo": REPO, "numbers": [101]},
                context_digest=JournalContextDigest(hash="sha256:" + "0" * 64),
                result={"success": True},
                duration_ms=1.0,
            )
        )
    )
    entries = read_journal(journal_dir, since=datetime(2030, 1, 5, 8, 0, tzinfo=UTC))
    assert [entry.command for entry in entries] == ["issue-claim"]


def test_gateway_config_and_host_wire_journal_keep_days(tmp_path):
    """lushly-dev/afd#2413: GatewayConfig parses journal.keepDays, rejects negatives, and
    build_gateway_host prunes old day files using config.journal.keep_days."""
    from datetime import UTC, datetime

    from botcore.context import ExecutionContext
    from pydantic import ValidationError

    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.github import FakeGitHub, fake_world
    from botcore_factory.gateway.hosts import build_gateway_host

    base = {
        "bot": "example-factory[bot]",
        "owner": "owner",
        "repositories": [REPO],
        "ownerEmails": ["owner@example.com"],
    }
    assert GatewayConfig(**base).journal.keep_days == 365
    cfg = GatewayConfig(**base, journal={"keepDays": 2})
    assert cfg.journal.keep_days == 2
    with pytest.raises(ValidationError):
        GatewayConfig(**base, journal={"keepDays": -1})

    state_dir = tmp_path / "state"
    journal_dir = state_dir / "journal"
    journal_dir.mkdir(parents=True)
    for day in ("2030-01-01", "2030-01-03", "2030-01-04"):
        (journal_dir / f"{day}.jsonl").write_text("", encoding="utf-8")
    github_file = tmp_path / "github.json"
    github_file.write_text(json.dumps(fake_world({}, REPO)), encoding="utf-8")
    build_gateway_host(
        "owner",
        ExecutionContext(state_dir, profile="remote-caller"),
        github=FakeGitHub(github_file, bot=cfg.bot),
        config=cfg,
        state=GatewayState(state_dir),
        clock=lambda: datetime(2030, 1, 4, 12, 0, tzinfo=UTC),
    )
    assert sorted(p.stem for p in journal_dir.glob("*.jsonl")) == ["2030-01-03", "2030-01-04"]


def _journal_record(timestamp: str):
    from afd.core.journal import JournalContextDigest, JournalRecord

    return JournalRecord(
        timestamp=timestamp,
        command="issue-claim",
        input={"repo": REPO, "numbers": [101]},
        context_digest=JournalContextDigest(hash="sha256:" + "0" * 64),
        result={"success": True},
        duration_ms=1.0,
    )


def test_daily_journal_sink_numbers_across_days_and_reads_its_range(tmp_path):
    """lushly-dev/afd#3138: seq runs on across day files, and read keeps to its range."""
    import asyncio

    from afd.core.journal import JournalRange

    from botcore_factory.gateway.state import DailyJournalSink

    journal_dir = tmp_path / "journal"
    sink = DailyJournalSink(journal_dir, keep_days=0)
    stamps = ["2030-01-01T01:00:00Z", "2030-01-01T02:00:00Z", "2030-01-02T01:00:00Z"]
    stamps += ["2030-01-03T01:00:00Z", "2030-01-03T02:00:00Z"]
    seqs = [asyncio.run(sink.append(_journal_record(stamp))).seq for stamp in stamps]
    assert seqs == [1, 2, 3, 4, 5]
    assert sorted(p.stem for p in journal_dir.glob("*.jsonl")) == [
        "2030-01-01",
        "2030-01-02",
        "2030-01-03",
    ]

    def read(range=None):
        return [entry.seq for entry in asyncio.run(sink.read(range))]

    assert read() == [1, 2, 3, 4, 5]
    assert read(JournalRange(from_seq=2, to_seq=4)) == [2, 3, 4]
    assert read(JournalRange(from_seq=4)) == [4, 5]
    assert read(JournalRange(to_seq=1)) == [1]
    assert read(JournalRange(from_seq=6)) == []

    # A new sink (a restart) continues from the newest day file, across a day change.
    reopened = DailyJournalSink(journal_dir, keep_days=0)
    assert asyncio.run(reopened.append(_journal_record("2030-01-04T01:00:00Z"))).seq == 6


def test_daily_journal_sink_mends_an_unfinished_last_line(tmp_path):
    """lushly-dev/afd#3138: like FileJournalSink, a torn last line is cut and a whole entry
    that lacks its newline is kept, and both count toward the next seq."""
    import asyncio

    from afd.core.journal import JournalEntry, serialize_journal_entry

    from botcore_factory.gateway.state import DailyJournalSink

    journal_dir = tmp_path / "journal"
    journal_dir.mkdir()
    whole = serialize_journal_entry(
        JournalEntry.from_record(7, _journal_record("2030-01-01T01:00:00Z"))
    )
    (journal_dir / "2030-01-01.jsonl").write_text(whole, encoding="utf-8")  # No newline.
    torn = serialize_journal_entry(
        JournalEntry.from_record(1, _journal_record("2030-01-02T01:00:00Z"))
    )
    (journal_dir / "2030-01-02.jsonl").write_text(torn[:20], encoding="utf-8")

    sink = DailyJournalSink(journal_dir, keep_days=0)
    assert [entry.seq for entry in asyncio.run(sink.read())] == [7]
    assert asyncio.run(sink.append(_journal_record("2030-01-02T02:00:00Z"))).seq == 8
    assert asyncio.run(sink.append(_journal_record("2030-01-01T03:00:00Z"))).seq == 9
    assert [entry.seq for entry in asyncio.run(sink.read())] == [7, 8, 9]
    assert (journal_dir / "2030-01-02.jsonl").read_text(encoding="utf-8").count("\n") == 1
    assert (journal_dir / "2030-01-01.jsonl").read_text(encoding="utf-8").count("\n") == 2


def test_daily_journal_sink_numbers_past_a_journal_numbered_per_day(tmp_path):
    """lushly-dev/afd#3138: a journal written when each day restarted at 1 is numbered on
    from its highest seq, whichever day file holds it."""
    import asyncio

    from afd.core.journal import JournalEntry, serialize_journal_entry

    from botcore_factory.gateway.state import DailyJournalSink

    journal_dir = tmp_path / "journal"
    journal_dir.mkdir()
    for day, count in (("2030-01-01", 3), ("2030-01-02", 1)):
        lines = [
            serialize_journal_entry(
                JournalEntry.from_record(seq, _journal_record(f"{day}T01:00:00Z"))
            )
            for seq in range(1, count + 1)
        ]
        (journal_dir / f"{day}.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    sink = DailyJournalSink(journal_dir, keep_days=0)
    assert asyncio.run(sink.append(_journal_record("2030-01-02T02:00:00Z"))).seq == 4

    # Two routes' sinks once wrote one file: its highest seq can come before its last line.
    lines = [
        serialize_journal_entry(
            JournalEntry.from_record(seq, _journal_record("2030-01-03T01:00:00Z"))
        )
        for seq in (1, 2, 9, 2)
    ]
    (journal_dir / "2030-01-03.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    sink = DailyJournalSink(journal_dir, keep_days=0)
    assert asyncio.run(sink.append(_journal_record("2030-01-03T02:00:00Z"))).seq == 10


def test_daily_journal_sink_keeps_its_numbering_past_retention(tmp_path):
    """lushly-dev/afd#3138: retention keeps the newest day file however old, so a restart
    after a quiet spell numbers on rather than from 1."""
    import asyncio
    from datetime import UTC, datetime

    from botcore_factory.gateway.state import DailyJournalSink

    journal_dir = tmp_path / "journal"
    day_one = DailyJournalSink(
        journal_dir, keep_days=1, clock=lambda: datetime(2030, 1, 1, tzinfo=UTC)
    )
    for stamp in ("2030-01-01T01:00:00Z", "2030-01-01T02:00:00Z"):
        asyncio.run(day_one.append(_journal_record(stamp)))
    later = DailyJournalSink(
        journal_dir, keep_days=1, clock=lambda: datetime(2030, 1, 5, tzinfo=UTC)
    )
    assert (journal_dir / "2030-01-01.jsonl").exists()
    assert asyncio.run(later.append(_journal_record("2030-01-05T01:00:00Z"))).seq == 3
    # Once a newer file carries the numbering, the old one goes at the next day's first write
    # (pruning runs before that write, so the day before stays until the day after).
    asyncio.run(later.append(_journal_record("2030-01-06T01:00:00Z")))
    assert sorted(p.stem for p in journal_dir.glob("*.jsonl")) == ["2030-01-05", "2030-01-06"]


def test_daily_journal_sink_mends_a_line_a_failed_write_left(tmp_path, monkeypatch):
    """lushly-dev/afd#3138: after a write fails part-way (a full disk), the next append cuts
    the half line and numbers on from what is on disk."""
    import asyncio

    from botcore_factory.gateway import state as state_module

    journal_dir = tmp_path / "journal"
    sink = state_module.DailyJournalSink(journal_dir, keep_days=0)
    assert asyncio.run(sink.append(_journal_record("2030-01-01T01:00:00Z"))).seq == 1

    class FullDisk:
        def __init__(self, path, *args, **kwargs):
            self.file = open(path, *args, **kwargs)  # noqa: SIM115

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.file.close()

        def write(self, text):
            self.file.write(text[: len(text) // 2])
            raise OSError(28, "No space left on device")

    def full_disk(path, mode="r", *args, **kwargs):  # Appends fail; reads still work.
        return (
            FullDisk(path, mode, *args, **kwargs)
            if "a" in mode
            else open(path, mode, *args, **kwargs)
        )  # noqa: SIM115

    monkeypatch.setattr(state_module, "open", full_disk, raising=False)
    with pytest.raises(OSError):
        asyncio.run(sink.append(_journal_record("2030-01-01T02:00:00Z")))
    monkeypatch.undo()
    assert asyncio.run(sink.append(_journal_record("2030-01-01T03:00:00Z"))).seq == 2
    assert [entry.seq for entry in asyncio.run(sink.read())] == [1, 2]

    # The first write of a day after a quiet spell longer than keep_days fails part-way: its
    # torn file is the newest, but the older file still carries the numbering.
    quiet = state_module.DailyJournalSink(tmp_path / "quiet", keep_days=7)
    assert asyncio.run(quiet.append(_journal_record("2030-01-01T01:00:00Z"))).seq == 1
    monkeypatch.setattr(state_module, "open", full_disk, raising=False)
    with pytest.raises(OSError):
        asyncio.run(quiet.append(_journal_record("2030-02-01T01:00:00Z")))
    monkeypatch.undo()
    assert asyncio.run(quiet.append(_journal_record("2030-02-01T02:00:00Z"))).seq == 2


def test_hosts_sharing_a_state_share_one_journal_numbering(run, tmp_path):
    """lushly-dev/afd#3138: every route's host on one GatewayState writes through one sink, so
    two hosts that take turns never repeat a seq (each once kept its own count)."""
    import asyncio

    from afd.core.commands import CommandContext

    from botcore_factory.gateway.harness import ROUTE_ACTORS

    run()
    run_dir = tmp_path / "run"
    config = GatewayConfig.model_validate_json((run_dir / "config.json").read_text("utf-8"))
    state = GatewayState(run_dir / "state")
    hosts = [
        build_gateway_host(
            "lane",
            ExecutionContext(run_dir / "state", profile="remote-caller"),
            github=FakeGitHub(run_dir / "github.json", bot=config.bot),
            config=config,
            state=state,
            actor=ROUTE_ACTORS["lane"],
        )
        for _ in range(2)
    ]
    context = CommandContext(actor=ROUTE_ACTORS["lane"])
    arguments = {"repo": REPO, "numbers": [101], "holder": HOLDER}
    for host in (hosts[0], hosts[1], hosts[0]):
        asyncio.run(host.execute("issue-claim", arguments, context))
    assert [entry.seq for entry in read_journal(state.journal_dir)] == [1, 2, 3]


def test_gateway_audit_since_skips_older_day_files(run, tmp_path):
    """lushly-dev/afd#2413: gateway-audit(since=...) skips opening day files before since."""
    gateway = run()
    gateway.edit(lambda d: d.update({"pullRequests": []}))
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    journal_dir = tmp_path / "run" / "state" / "journal"
    # Plant a corrupt older day file; gateway-audit with a later `since` must never open it.
    (journal_dir / "2020-01-01.jsonl").write_text("{corrupt\n", encoding="utf-8")
    audit = gateway("owner", "gateway-audit", repo=REPO, since="2030-02-03T00:00:00Z")
    assert audit.success
    assert [row["command"] for row in audit.data["entries"]] == ["issue-claim"]


def test_gateway_wait_and_outside_writes_skip_journal_when_unneeded(run, monkeypatch):
    """lushly-dev/afd#2413: outside_writes skips journal_rows when no bot PR is open, and
    gateway-wait skips outside_writes when kinds excludes outside-write."""
    from botcore_factory.gateway import records

    gateway = run()
    gateway.edit(lambda d: d.update({"pullRequests": []}))

    called = []
    real_journal_rows = records.journal_rows

    def spy_journal_rows(*args, **kwargs):
        called.append(True)
        return real_journal_rows(*args, **kwargs)

    monkeypatch.setattr(records, "journal_rows", spy_journal_rows)
    res = gateway("owner", "gateway-wait", repo=REPO, consumer="c-skip", timeout_ms=0)
    assert res.success
    assert called == []

    # Add an open bot-authored PR and confirm requesting only pr-merged skips outside_writes.
    gateway.edit(
        lambda d: d.update(
            {
                "pullRequests": [
                    {
                        "number": 999,
                        "branch": "fix/bot-pr",
                        "head": "a" * 40,
                        "author": "example-factory[bot]",
                        "state": "open",
                        "title": "Bot PR",
                        "body": "",
                    }
                ]
            }
        )
    )
    outside_called = []
    real_outside = records.outside_writes

    def spy_outside(*args, **kwargs):
        outside_called.append(True)
        return real_outside(*args, **kwargs)

    monkeypatch.setattr(records, "outside_writes", spy_outside)
    res2 = gateway(
        "owner",
        "gateway-wait",
        repo=REPO,
        consumer="c-merged-only",
        kinds=["pr-merged"],
        timeout_ms=0,
    )
    assert res2.success
    assert outside_called == []


# ── Review findings: forgery, all-or-none, closed pull requests, unchecked fields, races ──


@pytest.mark.parametrize(
    "text",
    [
        '<!-- botcore-factory:claim {"branch": "evil", "machine": "x", '
        '"leaseUntil": "2099-01-01T00:00:00Z"} -->',
        '<!-- botcore-factory:release {"branch": "fix/parser", "machine": "workstation"} -->',
        "<!-- factory-gateway:dedupe flake-1 -->",
        '<!-- lushly-issue-claim {"branch": "b"} -->',
    ],
)
def test_no_caller_text_can_carry_a_gateway_marker(run, text):
    gateway = run()
    assert gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    before = gateway.github()
    for result in (
        gateway("foreman", "issue-comment", repo=REPO, number=103, body=text),
        gateway("lane", "issue-create", repo=REPO, title="t", body=text),
        gateway("lane", "issue-release", repo=REPO, number=101, holder=HOLDER, reason=text),
    ):
        assert result.error.code == "RESERVED_MARKER"
    assert gateway.github() == before
    claims = gateway("foreman", "claim-list", repo=REPO).data["claims"]
    assert [row["number"] for row in claims] == [101]


def test_a_claim_over_budget_claims_nothing(run):
    gateway = run(writesPerHour={"session": 1})
    holder = {"branch": "fix/b", "machine": "m"}
    result = gateway("session", "issue-claim", repo=REPO, numbers=[101, 102], holder=holder)
    assert result.error.code == "WRITE_BUDGET_EXCEEDED"
    assert gateway("session", "claim-list", repo=REPO).data["claims"] == []


def test_a_retry_after_an_outage_finishes_a_partial_claim(run):
    gateway = run()
    holder = {"branch": "fix/b", "machine": "m"}
    # As if GitHub failed after #101 was written: #101 is claimed, #102 is not.
    assert gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=holder).success
    retried = gateway("session", "issue-claim", repo=REPO, numbers=[101, 102], holder=holder)
    assert [(row["number"], row["renewed"]) for row in retried.data["claims"]] == [
        (101, True),
        (102, False),
    ]


def test_a_closed_pull_request_is_never_merged_or_queued(run):
    gateway = run()
    head = "2222222222222222222222222222222222222222"
    result = gateway("owner", "pr-merge", repo=REPO, number=42, head=head)
    assert result.error.code == "PR_CLOSED" and "pr-status" in result.error.suggestion


def test_the_lane_can_turn_auto_merge_off_after_the_branch_moved(run, tmp_path):
    gateway = run()
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR47_HEAD, result="passed", summary="ok"
    ).success
    assert (
        gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["state"] == "queued"
    )
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 47).update(head="f" * 40)
    )
    cancelled = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, cancel=True)
    assert cancelled.data == {
        "state": "open",
        "autoMerge": False,
        "changed": True,
        "dequeued": False,
    }
    assert cancelled.reasoning == "Pull request 47: turned auto-merge off"
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.result == {"success": True, "data": {"dequeued": False}}


@pytest.mark.parametrize(
    "command,arguments",
    [
        (
            "issue-claim",
            {"numbers": [101], "holder": {"branch": "ghp_" + "a" * 36, "machine": "m"}},
        ),
        ("issue-comment", {"number": 101, "body": "ok", "dedupe_key": "AKIA" + "B" * 16}),
        ("pr-open", {"branch": "ghp_" + "c" * 36, "title": "t", "body": "b"}),
    ],
)
def test_every_text_field_is_checked_for_secrets(run, command, arguments):
    gateway = run()
    before = gateway.github()
    assert gateway("lane", command, repo=REPO, **arguments).error.code == "SECRET_IN_BODY"
    assert gateway.github() == before


@pytest.mark.parametrize(
    "ref", ["refs/factory/queue/../../heads/main", "refs/heads/a b", "refs/heads/x.lock"]
)
def test_a_malformed_ref_is_refused_before_the_upload_is_read(run, ref):
    result = run()(
        "lane",
        "branch-push",
        repo=REPO,
        ref=ref,
        head="d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3",
        bundle="bundle-7",
    )
    assert result.error.code == "REF_NOT_ALLOWED"


def test_pr_open_writes_the_closing_lines_and_refuses_its_callers(run):
    gateway = run()
    gateway.edit(lambda d: d["refs"].update({"refs/heads/fix/x": "a" * 40}))
    refused = gateway("lane", "pr-open", repo=REPO, branch="fix/x", title="t", body="Fixes #101")
    assert refused.error.code == "CLOSING_KEYWORD_IN_BODY"
    opened = gateway(
        "lane", "pr-open", repo=REPO, branch="fix/x", title="t", body="b", closes=[101]
    )
    assert gateway("lane", "pr-status", repo=REPO, number=opened.data["number"]).data["closes"] == [
        101
    ]


def test_pr_open_leaves_a_pull_request_it_did_not_open(run):
    gateway = run()
    gateway.edit(lambda d: d["refs"].update({"refs/heads/fix/hand": "b" * 40}))
    gateway.edit(
        lambda d: d["pullRequests"].append(
            {
                "number": 60,
                "state": "open",
                "branch": "fix/hand",
                "head": "b" * 40,
                "author": "example-owner",
            }
        )
    )
    result = gateway("lane", "pr-open", repo=REPO, branch="fix/hand", title="t", body="b")
    assert result.error.code == "NOT_GATEWAY_PR"


def test_release_needs_the_same_branch_and_machine(run):
    gateway = run()
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success
    other_machine = {"branch": "fix/parser", "machine": "laptop"}
    result = gateway(
        "lane", "issue-release", repo=REPO, number=101, holder=other_machine, reason="x"
    )
    assert result.error.code == "NOT_HOLDER"


def test_a_bad_cursor_or_time_is_a_validation_error(run):
    gateway = run()
    assert (
        gateway("cell", "comment-list", repo=REPO, number=103, cursor="x").error.code
        == "VALIDATION_ERROR"
    )
    assert (
        gateway("owner", "gateway-audit", repo=REPO, since="yesterday").error.code
        == "VALIDATION_ERROR"
    )


@pytest.mark.parametrize(
    "comment_at,live", [("2030-02-03T07:30:00Z", True), ("2030-02-03T09:00:00Z", False)]
)
def test_a_lushly_lease_lives_on_activity_before_the_cutover_only(run, comment_at, live):
    data = fixture("restart")
    data["now"] = "2030-02-03T11:15:00Z"  # 4.25 hours after the lease started at 07:00.
    data["claimComments"].append(
        {"number": 104, "author": "example-owner", "at": comment_at, "marker": "note", "claim": {}}
    )
    gateway = Run(run().directory, data)
    claims = {row["number"] for row in gateway("foreman", "claim-list", repo=REPO).data["claims"]}
    assert (104 in claims) is live


def test_a_merge_racing_a_push_is_reported_as_head_moved(tmp_path):
    from botcore_factory.gateway.github import HeadMoved

    assert apply_fixture(tmp_path / "run", {"fixture": fixture()}).success
    github = FakeGitHub(tmp_path / "run" / "github.json", bot="example-factory[bot]")
    with pytest.raises(HeadMoved) as moved:
        github.merge_pull(REPO, 47, "0" * 40, "merge")
    assert moved.value.head == PR47_HEAD


async def test_concurrent_claims_on_one_issue_leave_one_holder(tmp_path):
    import asyncio

    from afd import Actor
    from afd.core.commands import CommandContext

    from botcore_factory.gateway.harness import apply_fixture as apply

    assert apply(tmp_path / "run", {"fixture": fixture()}).success
    directory = tmp_path / "run"
    config = GatewayConfig.model_validate_json((directory / "config.json").read_text("utf-8"))
    state = GatewayState(directory / "state")
    # One process: one GitHub client and one state, shared by every route's host.
    shared = FakeGitHub(directory / "github.json", bot=config.bot)
    lane, foreman = (
        build_gateway_host(
            route,
            ExecutionContext(directory / "state", profile="remote-caller"),
            github=shared,
            config=config,
            state=state,
        )
        for route in ("lane", "foreman")
    )
    calls = [
        host.execute(
            "issue-claim",
            {"repo": REPO, "numbers": [101], "holder": {"branch": f"fix/{i}", "machine": "m"}},
            CommandContext(actor=Actor(kind="agent", id=f"caller-{i}")),
        )
        for i, host in enumerate([lane, foreman] * 4)
    ]
    results = await asyncio.gather(*calls)
    assert sum(result.success for result in results) == 1
    assert {r.error.code for r in results if not r.success} == {"ALREADY_CLAIMED"}


# ── A merge queue on main ───────────────────────────────────────────────


def behind_a_queue(run, number: int, head: str, **overrides):
    """A gateway whose pull request ``number`` targets a base with a merge queue, validated."""
    gateway = run(**overrides)
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == number).update(
            mergeQueue={"required": True}
        )
    )
    assert gateway(
        "lane", "verification-record", repo=REPO, head=head, result="passed", summary="ok"
    ).success
    return gateway


def test_without_a_queue_pr_merge_and_pr_status_name_none(run):
    gateway = run()
    assert gateway(
        "lane", "verification-record", repo=REPO, head=PR44_HEAD, result="passed", summary="ok"
    ).success
    assert "mergeQueue" not in gateway("lane", "pr-status", repo=REPO, number=44).data
    merged = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert merged.data == {"state": "merged", "autoMerge": False, "changed": True}


def test_behind_a_queue_a_green_pull_request_is_queued_never_merged_directly(run, monkeypatch):
    def direct(self, repo, number, head, method):
        raise AssertionError("A required merge queue refuses a direct merge")

    monkeypatch.setattr(FakeGitHub, "merge_pull", direct)
    gateway = behind_a_queue(run, 44, PR44_HEAD, mergeMethods={REPO: "squash"})
    queued = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    # Its check passed: into the queue itself, bound to the head, and no auto-merge.
    assert queued.data == {
        "state": "queued",
        "autoMerge": False,
        "changed": True,
        "mergeQueue": {"required": True, "queued": True, "state": "QUEUED", "position": 1},
    }
    assert "Added 44 to the merge queue" in queued.reasoning
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["state"] == "open" and pull["mergeQueue"]["head"] == PR44_HEAD
    # The caller waits on pr-status, which carries the same entry while it is open.
    status = gateway("lane", "pr-status", repo=REPO, number=44).data
    assert status["state"] == "open" and status["mergeQueue"] == queued.data["mergeQueue"]
    again = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert again.data["changed"] is False and again.data["mergeQueue"]["queued"] is True
    assert "already in the merge queue" in again.reasoning


def test_behind_a_queue_a_pull_request_whose_check_runs_waits_to_join_it(run):
    gateway = behind_a_queue(run, 47, PR47_HEAD)
    queued = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert queued.data == {
        "state": "queued",
        "autoMerge": True,
        "changed": True,
        "mergeQueue": {"required": True, "queued": False},
    }
    assert "once its checks pass" in queued.reasoning
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert pull["autoMergeHead"] == PR47_HEAD and pull["state"] == "open"


def test_behind_a_queue_nothing_left_to_wait_for_is_enqueued_at_the_head(run, monkeypatch):
    from botcore_factory.gateway.github import AlreadyMergeable

    def clean(self, repo, number, head, method):
        raise AlreadyMergeable()

    monkeypatch.setattr(FakeGitHub, "enable_auto_merge", clean)
    gateway = behind_a_queue(run, 47, PR47_HEAD)  # Its check still ran when it was read.
    queued = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert queued.data["state"] == "queued" and queued.data["autoMerge"] is False
    assert queued.data["mergeQueue"]["queued"] is True
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert pull["state"] == "open" and pull["mergeQueue"]["head"] == PR47_HEAD


def test_behind_a_queue_a_head_that_moves_is_head_moved(run, monkeypatch):
    from botcore_factory.gateway.github import HeadMoved

    def moved(self, repo, number, head):
        raise HeadMoved("9" * 40)

    monkeypatch.setattr(FakeGitHub, "enqueue_pull", moved)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    result = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert result.error.code == "HEAD_MOVED" and result.error.details["head"] == "9" * 40
    assert "before it was queued" in result.error.message


def test_a_queued_pull_request_keeps_its_claim_until_it_merges(run):
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(branch="fix/perf")
    )
    holder = {"branch": "fix/perf", "machine": "workstation"}
    assert gateway("lane", "issue-claim", repo=REPO, numbers=[103], holder=holder).success
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(closes=[103])
    )
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).data["state"] == (
        "queued"
    )
    claims = gateway("lane", "claim-list", repo=REPO).data["claims"]
    assert [claim["number"] for claim in claims] == [103]


def test_cancel_takes_a_pull_request_out_of_the_queue(run, tmp_path):
    """#2809: turning auto-merge off leaves a queued pull request in the queue, so cancel
    dequeues it, and the answer the journal keeps says it did."""
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    cancelled = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD, cancel=True)
    assert cancelled.data == {
        "state": "open",
        "autoMerge": False,
        "changed": True,
        "dequeued": True,
        "mergeQueue": {"required": True, "queued": False},
    }
    assert cancelled.reasoning == "Pull request 44: took it out of the merge queue"
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.command == "pr-merge" and entry.input["cancel"] is True
    assert entry.result == {"success": True, "data": {"dequeued": True}}
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeQueue"] == {"required": True} and pull["autoMerge"] is False
    # Open, not queued and no auto-merge: what a pull request the queue let go looks like.
    status = gateway("lane", "pr-status", repo=REPO, number=44).data
    assert (status["state"], status["autoMerge"]) == ("open", False)
    assert status["mergeQueue"] == {"required": True, "queued": False}
    again = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD, cancel=True)
    assert (again.data["changed"], again.data["dequeued"]) == (False, False)
    assert again.reasoning == "Pull request 44 was not set to merge"


def test_pr_status_says_why_the_queue_let_a_pull_request_go(run):
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    gone = {"at": "2030-02-03T10:01:00Z", "reason": "failed_checks"}
    gateway.edit(
        lambda d: next(p for p in d["pullRequests"] if p["number"] == 44).update(
            mergeQueue={"required": True, "removed": gone}
        )
    )
    status = gateway("lane", "pr-status", repo=REPO, number=44).data
    assert status["mergeQueue"] == {"required": True, "queued": False, "removed": gone}


def test_cancel_follows_auto_merge_into_the_queue(run, monkeypatch):
    """Auto-merge became a queue entry between the read and the write: cancelling reads again
    and takes it out of the queue, and reports what GitHub then shows."""
    gateway = behind_a_queue(run, 47, PR47_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["autoMerge"]
    disable = FakeGitHub.disable_auto_merge

    def raced(self, repo, number):
        # GitHub turned auto-merge into a queue entry first, so it refuses to turn it off.
        with self._write(repo) as data:
            pull = self._pull(data, number)
            pull.update(autoMerge=False, autoMergeHead=None)
            self._enqueue(pull, PR47_HEAD)
        disable(self, repo, number)

    monkeypatch.setattr(FakeGitHub, "disable_auto_merge", raced)
    cancelled = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, cancel=True)
    assert cancelled.data == {
        "state": "open",
        "autoMerge": False,
        "changed": True,
        "dequeued": True,
        "mergeQueue": {"required": True, "queued": False},
    }
    # GitHub refused the first step, so only the dequeue is named.
    assert cancelled.reasoning == "Pull request 47: took it out of the merge queue"
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert pull["mergeQueue"] == {"required": True}


def test_a_cancel_on_a_merged_pull_request_answers_the_same_shape(run, tmp_path):
    """#2809's review: a cancel answers dequeued whether the pull request merged before the
    call or during it, so a lane that reads it never meets a missing key."""
    gateway = run()
    merged = gateway("lane", "pr-merge", repo=REPO, number=41, head="1" * 40, cancel=True)
    assert merged.data == {
        "state": "merged",
        "autoMerge": False,
        "changed": False,
        "dequeued": False,
    }
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.input["cancel"] is True
    assert entry.result == {"success": True, "data": {"dequeued": False}}


def test_a_pull_request_that_merges_as_it_is_dequeued_is_reported_merged(run, monkeypatch):
    def merged(self, repo, number):
        with self._write(repo) as data:
            self._pull(data, number).update(
                state="merged", mergedAt="2030-02-03T10:00:30Z", mergeQueue={"required": True}
            )

    monkeypatch.setattr(FakeGitHub, "dequeue_pull", merged)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    result = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD, cancel=True)
    assert result.data == {
        "state": "merged",
        "autoMerge": False,
        "changed": False,
        "dequeued": True,
    }
    assert "merged before it could be cancelled" in result.reasoning


def test_auto_merge_turned_off_elsewhere_is_not_claimed(run, monkeypatch):
    """GitHub refused to turn auto-merge off because something else already had: the cancel
    changed nothing itself, so its reasoning claims no step."""
    from botcore_factory.gateway.github import GitHubRefused

    def gone(self, repo, number):
        with self._write(repo) as data:
            self._pull(data, number).update(autoMerge=False, autoMergeHead=None)
        raise GitHubRefused(200, "Auto-merge is not enabled")

    gateway = behind_a_queue(run, 47, PR47_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["autoMerge"]
    monkeypatch.setattr(FakeGitHub, "disable_auto_merge", gone)
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, cancel=True)
    assert (result.data["changed"], result.data["dequeued"]) == (True, False)
    assert result.reasoning == "Pull request 47 is no longer set to merge"


def test_the_audit_keeps_cancel_and_dequeued_only_as_booleans():
    from afd.core.journal import JournalContextDigest, JournalRecord

    from botcore_factory.gateway.records import audit_record

    def kept(cancel, dequeued):
        record = JournalRecord(
            timestamp="2030-02-03T10:00:00Z",
            command="pr-merge",
            input={"repo": REPO, "number": 44, "cancel": cancel},
            context_digest=JournalContextDigest(hash="sha256:" + "0" * 64),
            result={"success": True, "data": {"state": "open", "dequeued": dequeued}},
            duration_ms=1.0,
        )
        redacted = audit_record(record)
        return redacted.input, redacted.result

    assert kept(True, True) == (
        {"repo": REPO, "number": 44, "cancel": True},
        {"success": True, "data": {"dequeued": True}},
    )
    assert kept("ghp_" + "a" * 36, "yes") == ({"repo": REPO, "number": 44}, {"success": True})


def test_cancel_that_cannot_dequeue_says_it_is_still_queued(run, monkeypatch):
    monkeypatch.setattr(FakeGitHub, "dequeue_pull", lambda self, repo, number: None)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    result = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD, cancel=True)
    assert result.error.code == "STILL_QUEUED" and "pr-status" in result.error.suggestion
    assert result.error.details["dequeued"] is True  # It tried; GitHub still shows it queued.


def test_a_pull_request_closed_as_it_was_queued_is_not_reported_queued(run, monkeypatch):
    enqueue = FakeGitHub.enqueue_pull

    def closed(self, repo, number, head):
        entry = enqueue(self, repo, number, head)
        with self._write(repo) as data:
            self._pull(data, number).update(state="closed", mergeQueue={"required": True})
        return entry

    monkeypatch.setattr(FakeGitHub, "enqueue_pull", closed)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    result = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert result.error.code == "PR_CLOSED" and "pr-status" in result.error.suggestion


def test_an_enqueue_github_answered_is_reported_though_the_next_read_trails(run, monkeypatch):
    def trailing(self, repo, number, head):
        return {"state": "QUEUED", "position": 3}  # Taken; the read after shows nothing yet.

    monkeypatch.setattr(FakeGitHub, "enqueue_pull", trailing)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    queued = gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD)
    assert queued.data["mergeQueue"] == {
        "required": True,
        "queued": True,
        "state": "QUEUED",
        "position": 3,
    }


def test_auto_merge_github_does_not_show_is_not_reported_queued(run, monkeypatch):
    monkeypatch.setattr(FakeGitHub, "enable_auto_merge", lambda self, *args: None)
    gateway = behind_a_queue(run, 47, PR47_HEAD)
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD)
    assert result.error.code == "NOT_QUEUED" and "pr-merge again" in result.error.suggestion


def test_a_queue_entry_that_stays_is_not_blamed_on_auto_merge(run, monkeypatch):
    """GitHub refused to turn auto-merge off because it had become a queue entry, and the
    dequeue did not take: the refusal says the pull request is still queued, keeps GitHub's
    answer in its details, and does not blame auto-merge, which is off."""
    from botcore_factory.gateway.github import GitHubRefused

    def queued(self, repo, number):
        with self._write(repo) as data:
            pull = self._pull(data, number)
            pull.update(autoMerge=False, autoMergeHead=None)
            self._enqueue(pull, PR47_HEAD)
        raise GitHubRefused(200, "Auto-merge is not enabled")

    gateway = behind_a_queue(run, 47, PR47_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["autoMerge"]
    monkeypatch.setattr(FakeGitHub, "disable_auto_merge", queued)
    monkeypatch.setattr(FakeGitHub, "dequeue_pull", lambda self, repo, number: None)
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, cancel=True)
    assert result.error.code == "STILL_QUEUED"
    assert "after cancelling twice" in result.error.message
    assert result.error.details["dequeued"] is True
    assert result.error.details["refused"] == "Auto-merge is not enabled"


def test_a_refusal_to_turn_auto_merge_off_is_reported_not_swallowed(run, monkeypatch):
    from botcore_factory.gateway.github import GitHubRefused

    def forbidden(self, repo, number):
        raise GitHubRefused(200, "Resource not accessible by integration")

    gateway = behind_a_queue(run, 47, PR47_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["autoMerge"]
    monkeypatch.setattr(FakeGitHub, "disable_auto_merge", forbidden)
    result = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, cancel=True)
    assert result.error.code == "STILL_QUEUED"
    assert "Resource not accessible by integration" in result.error.message
    assert result.error.details["refused"] == "Resource not accessible by integration"
    assert "permission" in result.error.suggestion


def test_gateway_status_reports_deterministic_ages_and_graphql_rate_limit_on_every_route(run):
    gateway = run()
    for route in ROUTES:
        result = gateway(route, "gateway-status")
        assert result.success, result
        assert result.data["ages"] == {"appKey": 0, "token": 3600}
        assert "readOnlyToken" not in result.data["ages"]
        assert result.data["rateLimit"] == {
            "remaining": 5000,
            "resetAt": "2030-02-03T11:00:00Z",
            "graphql": {"remaining": 5000, "resetAt": "2030-02-03T11:00:00Z"},
        }


def test_gateway_status_respects_fixture_ages_and_rate_limit_overrides(run):
    gateway = run(
        ages={"appKey": 86400, "token": 1800},
        rateLimit={
            "remaining": 4200,
            "resetAt": "2030-02-03T10:45:00Z",
            "graphql": {"remaining": 3100, "resetAt": "2030-02-03T10:50:00Z"},
        },
    )
    data = gateway("owner", "gateway-status").data
    assert data["ages"] == {"appKey": 86400, "token": 1800}
    assert data["rateLimit"] == {
        "remaining": 4200,
        "resetAt": "2030-02-03T10:45:00Z",
        "graphql": {"remaining": 3100, "resetAt": "2030-02-03T10:50:00Z"},
    }
    rest_only = run(rateLimit={"remaining": 4100, "resetAt": "2030-02-03T10:40:00Z"})
    rest_data = rest_only("cell", "gateway-status").data
    assert rest_data["rateLimit"] == {"remaining": 4100, "resetAt": "2030-02-03T10:40:00Z"}
    assert "graphql" not in rest_data["rateLimit"]


def test_gateway_status_reports_read_only_token_age_when_present(run):
    gateway = run(ages={"appKey": 86400, "token": 1800, "readOnlyToken": 43200})
    for route in ROUTES:
        result = gateway(route, "gateway-status")
        assert result.success, result
        assert result.data["ages"] == {"appKey": 86400, "token": 1800, "readOnlyToken": 43200}


def test_issue_set_assignees_and_issue_comment_on_pull_request(run):
    gateway = run()
    # Foreman and owner can set assignees via issue-set, resolving @me to config.owner.
    assigned = gateway("foreman", "issue-set", repo=REPO, number=101, assignees=["@me"])
    assert assigned.success, assigned
    assert assigned.data["assignees"] == ["example-owner"]
    assert assigned.data["changed"] is True
    # Repeating with the same assignee is idempotent (changed=False).
    again = gateway("owner", "issue-set", repo=REPO, number=101, assignees=["example-owner"])
    assert again.success and again.data["changed"] is False
    # Cells and lane cannot call issue-set.
    assert not gateway("cell", "issue-set", repo=REPO, number=101, assignees=["@me"]).success
    assert not gateway("lane", "issue-set", repo=REPO, number=101, assignees=["@me"]).success

    # issue-comment works on an open pull request number as well as an issue, uses /pull/ URL,
    # and appears in PR-filtered gateway-audit.
    commented = gateway("lane", "issue-comment", repo=REPO, number=47, body="Experience note")
    assert commented.success, commented
    assert "/pull/47#issuecomment-" in commented.data["url"]
    pr47 = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert any(c["body"] == "Experience note" for c in pr47.get("comments", []))
    audit_pr = gateway("owner", "gateway-audit", repo=REPO, pr=47)
    assert audit_pr.success and any(
        e["command"] == "issue-comment" and e["target"] == "pr#47" for e in audit_pr.data["entries"]
    )


def test_branch_push_expected_head_refuses_unowned_branch_replace(run):
    """Opus I4: an unowned branch that the gateway never pushed cannot be force-replaced with
    expected_head."""
    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        refs={"refs/heads/fix/unowned": first},
        uploads={
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    unowned = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unowned",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not unowned.success and unowned.error.code == "NOT_FAST_FORWARD"


STALE_HEAD = "0f986754af1b697136dd78a97946a7fe4e44d2d0"
REBASED_HEAD = "64dc4794f46c6f8eaaa58be3d310ee22aa9e8f27"


def _stale_branch_gateway(run, *pulls: dict, at: str = STALE_HEAD):
    """``fleet/1747`` left on GitHub at ``at`` and a rebased head that does not contain it."""
    return run(
        refs={"refs/heads/fleet/1747": at},
        pullRequests=list(pulls),
        uploads={
            "bundle-rebased": {
                "repo": REPO,
                "heads": [REBASED_HEAD],
                "commits": [{"sha": REBASED_HEAD, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )


def _closed_attempt(**changes) -> dict:
    return {
        "number": 3687,
        "state": "closed",
        "branch": "fleet/1747",
        "head": STALE_HEAD,
        "author": "example-owner",
        "closes": [],
        **changes,
    }


def _push_rebased(gateway, route: str = "lane"):
    return gateway(
        route,
        "branch-push",
        repo=REPO,
        ref="refs/heads/fleet/1747",
        head=REBASED_HEAD,
        bundle="bundle-rebased",
    )


def test_the_lane_replaces_a_branch_a_closed_pull_request_left_behind(run):
    """#4626: a closed attempt's branch no longer blocks the lane's validated, rebased head;
    GitHub keeps the closed head under refs/pull/<n>/head."""
    gateway = _stale_branch_gateway(run, _closed_attempt())
    pushed = _push_rebased(gateway)
    assert pushed.success, pushed.error
    assert pushed.data["changed"] is True and pushed.data["replacedAbandoned"] == STALE_HEAD
    assert gateway.github()["refs"]["refs/heads/fleet/1747"] == REBASED_HEAD


def test_a_merged_pull_request_s_leftover_branch_is_replaced_too(run):
    gateway = _stale_branch_gateway(
        run, _closed_attempt(state="merged", author="example-factory[bot]")
    )
    assert _push_rebased(gateway).success


@pytest.mark.parametrize(
    ("pulls", "at"),
    [
        # An open pull request on the branch: its work is live, never replaced.
        ((_closed_attempt(), _closed_attempt(number=3700, state="open", head="a" * 40)), None),
        # The branch moved past the closed head: those commits are in no pull request.
        ((_closed_attempt(),), "b" * 40),
        # No pull request at all names the branch.
        ((), None),
        # A fork's branch of the same name is not this one.
        ((_closed_attempt(branch="fork:fleet/1747"),), None),
        # Another person's closed attempt: their pull request could not be reopened.
        ((_closed_attempt(author="someone-else"),), None),
    ],
)
def test_a_branch_that_is_not_only_a_closed_attempt_still_refuses(run, pulls, at):
    gateway = _stale_branch_gateway(run, *pulls, at=at or STALE_HEAD)
    refused = _push_rebased(gateway)
    assert not refused.success and refused.error.code == "NOT_FAST_FORWARD"
    assert gateway.github()["refs"]["refs/heads/fleet/1747"] == (at or STALE_HEAD)


def test_branch_push_expected_head_refuses_missing_ref_with_head_moved(run):
    """Opus I5 / Astra B4: a lease on a missing/deleted branch refuses HEAD_MOVED with head=None
    instead of recreating the branch."""
    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    missing = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/deleted",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not missing.success and missing.error.code == "HEAD_MOVED"
    assert missing.error.details["head"] is None


def test_branch_push_expected_head_allows_leased_replace_on_lane_and_rejects_stale_lease(run):
    """#3464: folded repairs replace a lane's own published head under expected_head; a stale
    lease is refused HEAD_MOVED, and omitting expected_head keeps fast-forward enforcement."""
    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    # Push fix/fold first through the gateway so the lane owns it.
    initial = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/fold",
        head=first,
        bundle="bundle-first",
    )
    assert initial.success

    # Without expected_head, a non-fast-forward replace is still refused.
    nff = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/fold",
        head=sibling,
        bundle="bundle-sibling",
    )
    assert not nff.success and nff.error.code == "NOT_FAST_FORWARD"

    # With a wrong expected_head, refused with HEAD_MOVED.
    stale = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/fold",
        head=sibling,
        bundle="bundle-sibling",
        expected_head="0" * 40,
    )
    assert not stale.success and stale.error.code == "HEAD_MOVED"

    # With the matching expected_head, the lane replaces its own previously pushed head.
    ok = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/fold",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert ok.success and ok.data["head"] == sibling and ok.data["changed"] is True
    assert gateway.github()["refs"]["refs/heads/fix/fold"] == sibling


def test_pr_merge_enqueue_only_refuses_pending_checks_without_auto_merge(run):
    """enqueue_only refuses CHECKS_NOT_PASSED instead of enabling autoMerge."""
    gateway = behind_a_queue(run, 47, PR47_HEAD)
    refused = gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, enqueue_only=True)
    assert not refused.success and refused.error.code == "CHECKS_NOT_PASSED"
    pr47 = next(p for p in gateway.github()["pullRequests"] if p["number"] == 47)
    assert pr47.get("autoMerge") is False


def test_consumed_uploads_do_not_exhaust_live_upload_quota(tmp_path):
    """Astra I16: six consecutive uploads + pushes by the same actor succeed because consumed
    uploads leave MAX_LIVE_UPLOADS while preserving retry safety."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.real_run import make_runner
    from botcore_factory.real_world import CliGit

    origin = tmp_path / "origin.git"
    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    runner = make_runner(str(repo_dir))
    runner(["git", "init", "--bare", "-q", str(origin)])
    runner(["git", "init", "-q", "--initial-branch=main"])
    runner(["git", "config", "user.name", "Owner"])
    runner(["git", "config", "user.email", "owner@example.org"])
    (repo_dir / "f.txt").write_text("0\n", encoding="utf-8")
    runner(["git", "add", "f.txt"])
    runner(["git", "commit", "-q", "-m", "base"])
    runner(["git", "remote", "add", "origin", str(origin)])
    runner(["git", "push", "-q", "origin", "main"])

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin)
    git = CliGit(runner, str(repo_dir), gateway=gw.client("lane"), repository=gw.repo)
    for i in range(1, 7):
        (repo_dir / "f.txt").write_text(f"{i}\n", encoding="utf-8")
        runner(["git", "add", "f.txt"])
        runner(["git", "commit", "-q", "-m", f"commit {i}"])
        head = runner(["git", "rev-parse", "HEAD"]).strip()
        git.push_head(str(repo_dir), "fix/quota", head, None)
    assert gw.raw_github.ref(gw.repo, "refs/heads/fix/quota") == head


def test_branch_push_leased_replace_replay_succeeds_after_lost_response(run):
    """Astra Pass 2 B2: replaying a successful leased repair push with the old expected_head
    succeeds idempotently when the ref still stands at the requested head, while deleted or
    independently moved refs are still refused HEAD_MOVED."""
    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    other = "f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    assert gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/replay",
        head=first,
        bundle="bundle-first",
    ).success
    pushed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/replay",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert pushed.success and pushed.data["changed"] is True

    # Lost-response replay with the same expected_head succeeds idempotently (changed=False).
    replayed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/replay",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert (
        replayed.success and replayed.data["changed"] is False and replayed.data["head"] == sibling
    )

    # If the ref independently moved elsewhere, the same replay is refused HEAD_MOVED.
    gateway.edit(lambda d: d["refs"].update({"refs/heads/fix/replay": other}))
    moved = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/replay",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not moved.success and moved.error.code == "HEAD_MOVED"


def test_pr_merge_enqueue_only_matches_lane_check_run_and_commit_status_rules(run):
    """Astra Pass 2 B6: enqueue_only accepts a passing legacy commit status when no check run
    matches, and refuses neutral/skipped check runs (matching the lane's check_status rules)."""
    # Legacy commit status passes when no check run matches.
    gw_status = behind_a_queue(run, 47, PR47_HEAD)
    gw_status.edit(
        lambda d: (
            d["checkRuns"].update({PR47_HEAD: []}),
            d["commitStatuses"].update({PR47_HEAD: [{"context": "ci-ok", "state": "success"}]}),
            next(p for p in d["pullRequests"] if p["number"] == 47).update(
                checks=[], mergeable="MERGEABLE"
            ),
        )
    )
    ok = gw_status("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, enqueue_only=True)
    assert ok.success and ok.data["state"] == "queued"

    # Neutral and skipped conclusions are refused under enqueue_only (never treated as passed).
    for conclusion in ("neutral", "skipped"):
        gw_bad = behind_a_queue(run, 47, PR47_HEAD)
        gw_bad.edit(
            lambda d, c=conclusion: (
                d["checkRuns"].update(
                    {PR47_HEAD: [{"name": "ci-ok", "status": "completed", "conclusion": c}]}
                ),
                next(p for p in d["pullRequests"] if p["number"] == 47).update(
                    checks=[], mergeable="MERGEABLE"
                ),
            )
        )
        refused = gw_bad(
            "lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD, enqueue_only=True
        )
        assert not refused.success and refused.error.code == "CHECKS_NOT_PASSED", conclusion


def test_legacy_release_replay_preserves_surviving_claim_label(tmp_path):
    """Astra Pass 3 B1: releasing one of two trusted legacy claims preserves status:in-progress
    and returns the actual retained label, and replaying that exact release keeps status:in-progress
    rather than replacing it with status:planned."""
    from gateway_test_helper import FakeGatewayHarness

    claim_a = (
        '<!-- botcore-factory:claim {"branch": "fix/a", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box-a"} -->\nClaim A'
    )
    claim_b = (
        '<!-- botcore-factory:claim {"branch": "fix/b", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box-b"} -->\nClaim B'
    )
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        config_extra={
            "cutover": {
                "from": "2030-01-01T09:00:00Z",
                "legacyUntil": "2030-01-05T00:00:00Z",
                "legacyAuthor": "Falkicon",
                "legacyMarkers": ["botcore-factory:claim"],
            }
        },
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "issues": [
                {
                    "number": 801,
                    "title": "Two legacy claims",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "Falkicon",
                            "at": "2030-01-01T08:10:00Z",
                            "body": claim_a,
                        },
                        {
                            "id": 2,
                            "author": "Falkicon",
                            "at": "2030-01-01T08:20:00Z",
                            "body": claim_b,
                        },
                    ],
                }
            ],
        },
    )
    args = {
        "repo": gw.repo,
        "number": 801,
        "holder": {"branch": "fix/b", "machine": "box-b"},
        "reason": "done",
    }
    first = gw.client("foreman").call("issue-release", args)
    assert first["success"] and first["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 801)["labels"]

    # Replaying the exact same release must NOT strip status:in-progress while fix/a is live.
    replay = gw.client("foreman").call("issue-release", args)
    assert replay["success"] and replay["data"]["changed"] is False
    assert replay["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 801)["labels"]
    assert "status:planned" not in gw.raw_github.issue(gw.repo, 801)["labels"]


def test_legacy_release_enforces_trusted_author_cutover_and_holder_machine(tmp_path):
    """Astra Pass 3 B2: untrusted commenters, post-cutover markers, and mismatched holder machines
    are refused by legacy release (only trusted cutover claims by the matching holder or owner force
    succeed)."""
    from gateway_test_helper import FakeGatewayHarness

    untrusted_claim = (
        '<!-- botcore-factory:claim {"branch": "fix/spoof", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box"} -->\nSpoofed'
    )
    trusted_claim = (
        '<!-- botcore-factory:claim {"branch": "fix/real", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box-a"} -->\nReal'
    )
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        config_extra={
            "cutover": {
                "from": "2030-01-01T09:00:00Z",
                "legacyUntil": "2030-01-05T00:00:00Z",
                "legacyAuthor": "Falkicon",
                "legacyMarkers": ["botcore-factory:claim"],
            }
        },
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "issues": [
                {
                    "number": 802,
                    "title": "Untrusted commenter",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "random-user",
                            "at": "2030-01-01T08:00:00Z",
                            "body": untrusted_claim,
                        }
                    ],
                },
                {
                    "number": 803,
                    "title": "Wrong machine on trusted legacy claim",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 2,
                            "author": "Falkicon",
                            "at": "2030-01-01T08:00:00Z",
                            "body": trusted_claim,
                        }
                    ],
                },
            ],
        },
    )
    spoof = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 802,
            "holder": {"branch": "fix/spoof", "machine": "box"},
            "reason": "steal",
        },
    )
    assert not spoof["success"] and spoof["error"]["code"] == "NOT_CLAIMED"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 802)["labels"]

    wrong_machine = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 803,
            "holder": {"branch": "fix/real", "machine": "wrong-box"},
            "reason": "mismatch",
        },
    )
    assert not wrong_machine["success"] and wrong_machine["error"]["code"] == "NOT_HOLDER"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 803)["labels"]


def test_branch_push_leased_replace_reconciles_when_github_ack_was_lost(run, monkeypatch):
    """Astra Pass 3 B4: if GitHub applies a leased push and then raises GitHubUnavailable before
    acknowledging it, the retry with the old expected_head reconciles and succeeds instead of
    refusing HEAD_MOVED."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    assert gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/lost-ack",
        head=first,
        bundle="bundle-first",
    ).success

    real_update = FakeGitHub.update_ref
    dropped = {"once": False}

    def drop_ack(self, repo, ref, head, expected):
        real_update(self, repo, ref, head, expected)
        if not dropped["once"] and head == sibling:
            dropped["once"] = True
            raise GitHubUnavailable("connection reset after GitHub updated ref", sent=True)

    monkeypatch.setattr(FakeGitHub, "update_ref", drop_ack)
    failed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/lost-ack",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not failed.success and failed.error.code == "GITHUB_UNAVAILABLE"
    assert gateway.github()["refs"]["refs/heads/fix/lost-ack"] == sibling

    # Retry with the original expected_head reconciles the persisted intent and succeeds.
    retried = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/lost-ack",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert retried.success and retried.data["head"] == sibling and retried.data["changed"] is False


def test_branch_push_replay_publishes_missing_review_check(run, monkeypatch):
    """Astra Pass 3 B5: if review check publication fails after a leased push, retrying branch-push
    reconciles and publishes the missing review check without creating duplicates."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    assert gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/review-heal",
        head=first,
        bundle="bundle-first",
    ).success
    assert gateway(
        "owner",
        "review-record",
        repo=REPO,
        branch="fix/review-heal",
        head=sibling,
        lanes=[{"lane": "code", "model": "gpt-6.2-astra", "effort": "high", "verdict": "pass"}],
    ).success

    real_check = FakeGitHub.create_check_run
    failed_once = {"done": False}

    def fail_review_check(self, repo, head, run_data):
        if not failed_once["done"] and head == sibling:
            failed_once["done"] = True
            raise GitHubUnavailable("check-run write interrupted", sent=True)
        return real_check(self, repo, head, run_data)

    monkeypatch.setattr(FakeGitHub, "create_check_run", fail_review_check)
    interrupted = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/review-heal",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not interrupted.success and interrupted.error.code == "GITHUB_UNAVAILABLE"

    # Replay reconciles the missing review check and publishes it.
    healed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/review-heal",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert healed.success and len(healed.data["checksPublished"]) == 1
    assert healed.data["checksPublished"][0]["conclusion"] == "success"

    # A second replay does not duplicate the already-published check run.
    second = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/review-heal",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert second.success and second.data["checksPublished"] == []


def test_issue_set_add_assignees_returns_actual_post_write_state_and_skips_noop(tmp_path):
    """Astra Pass 3 B13: add_assignees returns GitHub's actual post-write assignees (including
    concurrent additions), and re-adding an already-assigned login reports changed=False without
    spending write budget."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "issues": [
                {"number": 810, "title": "Concurrent assignees", "state": "open", "assignees": []}
            ]
        },
    )
    real_add = gw.raw_github.add_assignees

    def interleaved_add(repo, number, logins):
        # Simulate another assignee added on GitHub right between issue-get and POST /assignees.
        real_add(repo, number, ["collaborator"])
        return real_add(repo, number, logins)

    gw.raw_github.add_assignees = interleaved_add  # type: ignore[method-assign]
    added = gw.client("foreman").call(
        "issue-set", {"repo": gw.repo, "number": 810, "add_assignees": ["@me"]}
    )
    assert added["success"] and added["data"]["changed"] is True
    assert added["data"]["assignees"] == ["collaborator", "Falkicon"]
    assert added["data"]["addedAssignees"] == ["Falkicon"]

    # Re-adding an already-assigned user is a no-op (changed=False, zero write budget spent).
    writes_before = list(gw.state.get("writes", []))
    noop = gw.client("foreman").call(
        "issue-set", {"repo": gw.repo, "number": 810, "add_assignees": ["@me"]}
    )
    assert noop["success"] and noop["data"]["changed"] is False
    assert noop["data"]["addedAssignees"] == []
    assert gw.state.get("writes", []) == writes_before


def test_branch_push_leased_replace_retries_after_pre_update_github_failure(run, monkeypatch):
    """Astra Pass 4 B1: if GitHub fails BEFORE updating the ref on a leased replacement, the
    identical retry still sees the last confirmed head and succeeds (never NOT_FAST_FORWARD)."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    assert gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/pre-fail",
        head=first,
        bundle="bundle-first",
    ).success

    real_update = FakeGitHub.update_ref
    failed = {"once": False}

    def fail_before_write(self, repo, ref, head, expected):
        if not failed["once"] and head == sibling:
            failed["once"] = True
            raise GitHubUnavailable("503 before ref update", sent=False)
        return real_update(self, repo, ref, head, expected)

    monkeypatch.setattr(FakeGitHub, "update_ref", fail_before_write)
    outage = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/pre-fail",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert not outage.success and outage.error.code == "GITHUB_UNAVAILABLE"

    retried = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/pre-fail",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert retried.success and retried.data["changed"] is True and retried.data["head"] == sibling


def _two_legacy_claims_harness(tmp_path, *, labels=None, extra_comments=None):
    from gateway_test_helper import FakeGatewayHarness

    claim_a = (
        '<!-- botcore-factory:claim {"branch": "fix/a", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box-a"} -->\nClaim A'
    )
    claim_b = (
        '<!-- botcore-factory:claim {"branch": "fix/b", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box-b"} -->\nClaim B'
    )
    comments = [
        {"id": 1, "author": "Falkicon", "at": "2030-01-01T08:10:00Z", "body": claim_a},
        {"id": 2, "author": "Falkicon", "at": "2030-01-01T08:20:00Z", "body": claim_b},
        *(extra_comments or []),
    ]
    return FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        config_extra={
            "cutover": {
                "from": "2030-01-01T09:00:00Z",
                "legacyUntil": "2030-01-05T00:00:00Z",
                "legacyAuthor": "Falkicon",
                "legacyMarkers": ["botcore-factory:claim"],
            }
        },
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "issues": [
                {
                    "number": 850,
                    "title": "Two legacy claims",
                    "state": "open",
                    "labels": ["status:in-progress"] if labels is None else list(labels),
                    "comments": comments,
                }
            ],
        },
    )


def test_releasing_newer_legacy_claim_leaves_survivor_visible_in_claim_list(tmp_path):
    """Astra Pass 4 B2: releasing the newer of two live legacy claims leaves the older claim
    visible in claim-list and protected against a third branch calling issue-claim."""
    gw = _two_legacy_claims_harness(tmp_path)
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done",
        },
    )
    assert rel["success"]
    claims = gw.client("foreman").call("claim-list", {"repo": gw.repo})["data"]["claims"]
    assert len(claims) == 1 and claims[0]["holder"] == {"branch": "fix/a", "machine": "box-a"}
    steal = gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/c", "machine": "box-c"},
        },
    )
    assert not steal["success"] and steal["error"]["code"] == "ALREADY_CLAIMED"


def test_older_legacy_holder_releases_first_and_owner_can_force_release_survivor(tmp_path):
    """Astra Pass 4 B3: with two live legacy claims, the older holder can release first, and
    after the newer holder releases, an owner force-release releases the surviving holder."""
    gw1 = _two_legacy_claims_harness(tmp_path / "one")
    rel_old = gw1.client("foreman").call(
        "issue-release",
        {
            "repo": gw1.repo,
            "number": 850,
            "holder": {"branch": "fix/a", "machine": "box-a"},
            "reason": "done",
        },
    )
    assert rel_old["success"] and rel_old["data"]["changed"] is True

    gw2 = _two_legacy_claims_harness(tmp_path / "two")
    assert gw2.client("foreman").call(
        "issue-release",
        {
            "repo": gw2.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done",
        },
    )["success"]
    forced = gw2.client("owner").call(
        "issue-release",
        {
            "repo": gw2.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "force-clear",
            "force": True,
        },
    )
    assert forced["success"] and forced["data"]["changed"] is True
    assert gw2.client("owner").call("claim-list", {"repo": gw2.repo})["data"]["claims"] == []
    assert "status:planned" in gw2.raw_github.issue(gw2.repo, 850)["labels"]


def test_releasing_bot_renewed_legacy_claim_preserves_surviving_legacy_claim(tmp_path):
    """Astra Pass 4 B4: renewing the newer legacy holder through the gateway and then releasing it
    still preserves status:in-progress while the older legacy claim is live."""
    gw = _two_legacy_claims_harness(tmp_path)
    renewed = gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/b", "machine": "box-b"},
        },
    )
    assert renewed["success"]
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done",
        },
    )
    assert rel["success"] and rel["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 850)["labels"]
    assert "status:planned" not in gw.raw_github.issue(gw.repo, 850)["labels"]


def test_post_cutover_legacy_author_release_comment_is_ignored(tmp_path):
    """Astra Pass 4 B5: an owner-authored release comment written after cutover.start has no
    authority and must not remove a surviving legacy claim from label decisions."""
    post_cutover_release = (
        '<!-- botcore-factory:release {"branch": "fix/a", "machine": "box-a"} -->\nReleased'
    )
    gw = _two_legacy_claims_harness(
        tmp_path,
        extra_comments=[
            {
                "id": 3,
                "author": "Falkicon",
                "at": "2030-01-01T09:30:00Z",
                "body": post_cutover_release,
            }
        ],
    )
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done",
        },
    )
    assert rel["success"] and rel["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 850)["labels"]


def test_survivor_release_reports_actual_retained_label_when_status_missing(tmp_path):
    """Astra Pass 4 B6: when a status label was manually removed from an open issue, releasing one
    of two live claims reports record.label=None (not a fabricated status:planned)."""
    gw = _two_legacy_claims_harness(tmp_path, labels=[])
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done",
        },
    )
    assert rel["success"] and rel["data"]["record"]["label"] is None
    assert gw.raw_github.issue(gw.repo, 850)["labels"] == []


def test_branch_push_replay_compares_latest_app_review_check_after_verdict_flip(run):
    """Astra Pass 4 B7: recording pass -> fail -> pass on one head and replaying branch-push
    compares the latest App-published factory/review check and publishes the new success."""
    head = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-h": {
                "repo": REPO,
                "heads": [head],
                "commits": [{"sha": head, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            }
        }
    )
    assert gateway(
        "owner",
        "review-record",
        repo=REPO,
        branch="fix/flip",
        head=head,
        lanes=[{"lane": "code", "model": "m", "effort": "high", "verdict": "pass"}],
    ).success
    first = gateway(
        "lane", "branch-push", repo=REPO, ref="refs/heads/fix/flip", head=head, bundle="bundle-h"
    )
    assert first.success and first.data["checksPublished"][0]["conclusion"] == "success"

    assert gateway(
        "owner",
        "review-record",
        repo=REPO,
        branch="fix/flip",
        head=head,
        lanes=[{"lane": "code", "model": "m", "effort": "high", "verdict": "fail"}],
    ).success
    second = gateway(
        "lane", "branch-push", repo=REPO, ref="refs/heads/fix/flip", head=head, bundle="bundle-h"
    )
    assert second.success and second.data["checksPublished"][0]["conclusion"] == "failure"

    assert gateway(
        "owner",
        "review-record",
        repo=REPO,
        branch="fix/flip",
        head=head,
        lanes=[{"lane": "code", "model": "m", "effort": "high", "verdict": "pass"}],
    ).success
    third = gateway(
        "lane", "branch-push", repo=REPO, ref="refs/heads/fix/flip", head=head, bundle="bundle-h"
    )
    assert third.success and len(third.data["checksPublished"]) == 1
    assert third.data["checksPublished"][0]["conclusion"] == "success"
    runs = gateway.github()["checkRuns"][head]
    assert [r["conclusion"] for r in runs] == ["success", "failure", "success"]


def test_branch_push_reconcile_review_charges_spend_only_when_creating_check(tmp_path):
    """Astra Pass 4 B8: an unchanged-ref push charges write budget when reconciliation publishes a
    new review check, while an already-published replay spends nothing."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.gateway.harness import ROUTE_ACTORS

    head = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gw = FakeGatewayHarness(tmp_path / "gw")
    gw.state.put(
        "uploads",
        {
            "bundle-r": {
                "repo": gw.repo,
                "heads": [head],
                "commits": [{"sha": head, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "route": "lane",
                "by": ROUTE_ACTORS["lane"].id,
            }
        },
    )
    assert gw.client("lane").call(
        "branch-push",
        {"repo": gw.repo, "ref": "refs/heads/fix/spend", "head": head, "bundle": "bundle-r"},
    )["success"]
    assert gw.client("owner").call(
        "review-record",
        {
            "repo": gw.repo,
            "branch": "fix/spend",
            "head": head,
            "lanes": [{"lane": "code", "model": "m", "effort": "high", "verdict": "pass"}],
        },
    )["success"]

    writes_before = len(gw.state.get("writes", []))
    created = gw.client("lane").call(
        "branch-push",
        {"repo": gw.repo, "ref": "refs/heads/fix/spend", "head": head, "bundle": "bundle-r"},
    )
    assert created["success"] and len(created["data"]["checksPublished"]) == 1
    writes_after_create = len(gw.state.get("writes", []))
    assert writes_after_create == writes_before + 1

    # Already-published replay is free (no extra write budget spent).
    noop = gw.client("lane").call(
        "branch-push",
        {"repo": gw.repo, "ref": "refs/heads/fix/spend", "head": head, "bundle": "bundle-r"},
    )
    assert noop["success"] and noop["data"]["checksPublished"] == []
    assert len(gw.state.get("writes", [])) == writes_after_create


def test_issue_set_add_assignees_matches_case_insensitively_with_github_spelling(tmp_path):
    """Astra Pass 4 B11: add_assignees compares logins case-insensitively and returns GitHub's
    canonicalized spelling; repeating with different case is a no-op spending zero writes."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "issues": [{"number": 860, "title": "Canonical case", "state": "open", "assignees": []}]
        },
    )
    real_add = gw.raw_github.add_assignees

    def canonical_add(repo, number, logins):
        return real_add(repo, number, [login.lower() for login in logins])

    gw.raw_github.add_assignees = canonical_add  # type: ignore[method-assign]
    first = gw.client("foreman").call(
        "issue-set", {"repo": gw.repo, "number": 860, "add_assignees": ["OcToCaT"]}
    )
    assert first["success"] and first["data"]["changed"] is True
    assert first["data"]["assignees"] == ["octocat"]
    assert first["data"]["addedAssignees"] == ["octocat"]

    writes_before = list(gw.state.get("writes", []))
    second = gw.client("foreman").call(
        "issue-set", {"repo": gw.repo, "number": 860, "add_assignees": ["OcToCaT"]}
    )
    assert second["success"] and second["data"]["changed"] is False
    assert second["data"]["addedAssignees"] == []
    assert gw.state.get("writes", []) == writes_before


def test_failed_fast_forward_on_unowned_branch_never_grants_lease_ownership(run, monkeypatch):
    """Astra Pass 5 B1: a failed fast-forward attempt on an unowned branch must NOT grant
    non-fast-forward replacement ownership via pending.previous."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    base = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0"
    ff_head = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1"
    sibling = "c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2"
    gateway = run(
        refs={"refs/heads/fix/unowned-ff": base},
        uploads={
            "bundle-ff": {
                "repo": REPO,
                "heads": [ff_head],
                "ancestors": [base],
                "commits": [{"sha": ff_head, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    real_update = FakeGitHub.update_ref

    def fail_ff(self, repo, ref, head, expected):
        if head == ff_head:
            raise GitHubUnavailable("503 before ref update", sent=False)
        return real_update(self, repo, ref, head, expected)

    monkeypatch.setattr(FakeGitHub, "update_ref", fail_ff)
    failed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unowned-ff",
        head=ff_head,
        bundle="bundle-ff",
    )
    assert not failed.success and failed.error.code == "GITHUB_UNAVAILABLE"

    # Now attempting a non-fast-forward leased replace of 'base' MUST still be refused.
    steal = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unowned-ff",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=base,
    )
    assert not steal.success and steal.error.code == "NOT_FAST_FORWARD"


def test_unleased_push_lost_ack_reconciles_so_next_leased_repair_succeeds(run, monkeypatch):
    """Astra Pass 5 B2: when an initial unleased push succeeds on GitHub but loses its ack, the
    identical unleased retry reconciles and confirms the head so the next leased repair succeeds."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    first = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-first": {
                "repo": REPO,
                "heads": [first],
                "commits": [{"sha": first, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sibling": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )
    real_update = FakeGitHub.update_ref
    dropped = {"once": False}

    def drop_initial_ack(self, repo, ref, head, expected):
        real_update(self, repo, ref, head, expected)
        if not dropped["once"] and head == first:
            dropped["once"] = True
            raise GitHubUnavailable("connection reset after initial push", sent=True)

    monkeypatch.setattr(FakeGitHub, "update_ref", drop_initial_ack)
    lost = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unleased-ack",
        head=first,
        bundle="bundle-first",
    )
    assert not lost.success and lost.error.code == "GITHUB_UNAVAILABLE"

    # Identical unleased retry succeeds AND confirms 'first' as owned by the gateway.
    retried = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unleased-ack",
        head=first,
        bundle="bundle-first",
    )
    assert retried.success and retried.data["changed"] is False

    # Subsequent leased repair on 'first' must succeed (never NOT_FAST_FORWARD).
    repaired = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/unleased-ack",
        head=sibling,
        bundle="bundle-sibling",
        expected_head=first,
    )
    assert (
        repaired.success and repaired.data["head"] == sibling and repaired.data["changed"] is True
    )


def test_older_live_legacy_holder_can_renew_and_survives_newer_expiry_in_claim_list(tmp_path):
    """Astra Pass 5 B3: with two live legacy claims, the older holder can renew without
    ALREADY_CLAIMED, and if the newer holder's renewal expires while the older lease still has
    time left, claim-list still reports the live older holder."""
    gw = _two_legacy_claims_harness(tmp_path)
    # Older holder 'fix/a' renews cleanly.
    renew_old = gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/a", "machine": "box-a"},
            "lease_hours": 10.0,
        },
    )
    assert renew_old["success"] and renew_old["data"]["claims"][0]["renewed"] is True

    # Reset to a second harness where newer holder 'fix/b' gets a short renewal that expires
    # while older legacy 'fix/a' (lease until 14:00) is still live at 12:00.
    gw2 = _two_legacy_claims_harness(tmp_path / "exp")
    short_renew = gw2.client("foreman").call(
        "issue-claim",
        {
            "repo": gw2.repo,
            "numbers": [850],
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "lease_hours": 1.0,
        },
    )
    assert short_renew["success"]
    # Advance clock to 12:00 (past fix/b's 11:00 expiry, before fix/a's 14:00 expiry).
    with gw2.raw_github._write(gw2.repo) as data:
        data["now"] = "2030-01-01T12:00:00Z"
    claims = gw2.client("foreman").call("claim-list", {"repo": gw2.repo})["data"]["claims"]
    assert len(claims) == 1
    assert claims[0]["holder"] == {"branch": "fix/a", "machine": "box-a"}
    assert claims[0]["stale"] is False


def test_replaying_earlier_holders_release_after_second_release_is_idempotent(tmp_path):
    """Astra Pass 5 B4: after holders A and B both release, replaying A's release returns
    changed=False instead of NOT_CLAIMED."""
    gw = _two_legacy_claims_harness(tmp_path)
    args_a = {
        "repo": gw.repo,
        "number": 850,
        "holder": {"branch": "fix/a", "machine": "box-a"},
        "reason": "done-a",
    }
    args_b = {
        "repo": gw.repo,
        "number": 850,
        "holder": {"branch": "fix/b", "machine": "box-b"},
        "reason": "done-b",
    }
    assert gw.client("foreman").call("issue-release", args_a)["success"]
    assert gw.client("foreman").call("issue-release", args_b)["success"]
    replay_a = gw.client("foreman").call("issue-release", args_a)
    assert replay_a["success"] and replay_a["data"]["changed"] is False


def test_closed_issue_release_and_replay_report_consistent_retained_status_label(tmp_path):
    """Astra Pass 5 B5: releasing a closed issue that retains status:triage reports
    record.label='status:triage' on BOTH the initial release and its idempotent replay."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "issues": [
                {
                    "number": 870,
                    "title": "Closed with triage",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ]
        },
    )
    holder = {"branch": "fix/closed-triage", "machine": "box"}
    assert gw.client("foreman").call(
        "issue-claim", {"repo": gw.repo, "numbers": [870], "holder": holder}
    )["success"]
    with gw.raw_github._write(gw.repo) as data:
        data["issues"][0]["state"] = "closed"
        data["issues"][0]["labels"] = ["status:in-progress", "status:triage"]

    args = {"repo": gw.repo, "number": 870, "holder": holder, "reason": "closed"}
    first = gw.client("foreman").call("issue-release", args)
    assert first["success"] and first["data"]["record"]["label"] == "status:triage"
    replay = gw.client("foreman").call("issue-release", args)
    assert replay["success"] and replay["data"]["changed"] is False
    assert replay["data"]["record"]["label"] == "status:triage"


def test_definitive_push_failure_restores_prior_pushed_ref_and_never_adopts_external_write(
    run, monkeypatch
):
    """Astra Pass 6 B1: a definitively rejected ref update (GitHubUnavailable(sent=False) or
    GitHubRefused) restores the prior pushedRefs record so a later retry never adopts an external
    writer landing the same head as gateway-owned."""
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    head_ext = "d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3"
    sibling = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
    gateway = run(
        uploads={
            "bundle-ext": {
                "repo": REPO,
                "heads": [head_ext],
                "commits": [{"sha": head_ext, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
            "bundle-sib": {
                "repo": REPO,
                "heads": [sibling],
                "commits": [{"sha": sibling, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "actor": "lane@workstation",
            },
        },
    )

    def fail_definitively(self, repo, ref, head, expected):
        raise GitHubUnavailable("connect refused before sending", sent=False)

    monkeypatch.setattr(FakeGitHub, "update_ref", fail_definitively)
    failed = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/ext-landed",
        head=head_ext,
        bundle="bundle-ext",
    )
    assert not failed.success and failed.error.code == "GITHUB_UNAVAILABLE"

    # Now an external writer independently lands head_ext on the branch.
    monkeypatch.undo()
    gateway.edit(lambda d: d["refs"].update({"refs/heads/fix/ext-landed": head_ext}))

    # Retrying the unleased push succeeds (already at head_ext) but MUST NOT adopt ownership!
    replay = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/ext-landed",
        head=head_ext,
        bundle="bundle-ext",
    )
    assert replay.success and replay.data["changed"] is False

    # Therefore a subsequent non-fast-forward leased replace MUST still be refused.
    steal = gateway(
        "lane",
        "branch-push",
        repo=REPO,
        ref="refs/heads/fix/ext-landed",
        head=sibling,
        bundle="bundle-sib",
        expected_head=head_ext,
    )
    assert not steal.success and steal.error.code == "NOT_FAST_FORWARD"


def test_renewing_both_legacy_holders_then_releasing_second_preserves_first_renewal(tmp_path):
    """Astra Pass 6 B2: renewing BOTH live legacy holders through the gateway and then releasing
    the second keeps status:in-progress and leaves the first renewal visible in claim-list."""
    gw = _two_legacy_claims_harness(tmp_path)
    assert gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/a", "machine": "box-a"},
            "lease_hours": 4.0,
        },
    )["success"]
    assert gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "lease_hours": 4.0,
        },
    )["success"]
    rel_b = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 850,
            "holder": {"branch": "fix/b", "machine": "box-b"},
            "reason": "done-b",
        },
    )
    assert rel_b["success"] and rel_b["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 850)["labels"]
    claims = gw.client("foreman").call("claim-list", {"repo": gw.repo})["data"]["claims"]
    assert len(claims) == 1 and claims[0]["holder"] == {"branch": "fix/a", "machine": "box-a"}


def test_replaying_machine_a_release_after_machine_b_claims_same_branch_is_idempotent(tmp_path):
    """Astra Pass 6 B3: after machine A releases a branch and machine B claims the same branch,
    replaying A's release returns changed=False and preserves machine B's live claim."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "issues": [
                {
                    "number": 880,
                    "title": "Reclaimed same branch",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ]
        },
    )
    holder_a = {"branch": "fix/shared", "machine": "machine-a"}
    holder_b = {"branch": "fix/shared", "machine": "machine-b"}
    assert gw.client("foreman").call(
        "issue-claim", {"repo": gw.repo, "numbers": [880], "holder": holder_a}
    )["success"]
    rel_a = {
        "repo": gw.repo,
        "number": 880,
        "holder": holder_a,
        "reason": "handed-off",
    }
    assert gw.client("foreman").call("issue-release", rel_a)["success"]
    assert gw.client("foreman").call(
        "issue-claim", {"repo": gw.repo, "numbers": [880], "holder": holder_b}
    )["success"]

    # Replaying machine A's release returns changed=False and leaves machine B holding #880.
    replay = gw.client("foreman").call("issue-release", rel_a)
    assert replay["success"] and replay["data"]["changed"] is False
    assert replay["data"]["record"]["label"] == "status:in-progress"
    claims = gw.client("foreman").call("claim-list", {"repo": gw.repo})["data"]["claims"]
    assert len(claims) == 1 and claims[0]["holder"] == holder_b


def test_release_retry_clears_in_progress_when_only_expired_standing_claim_remains(
    tmp_path, monkeypatch
):
    """Astra Pass 6 B4: if the label write fails after the last live holder posts its release
    comment, retrying the release clears status:in-progress even when an expired standing claim
    remains on the issue."""

    gw = _two_legacy_claims_harness(tmp_path)
    # Renew fix/a via the gateway with a short lease (1h -> expires 11:00) while legacy fix/b
    # stays live until 14:00.
    assert gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [850],
            "holder": {"branch": "fix/a", "machine": "box-a"},
            "lease_hours": 1.0,
        },
    )["success"]
    # Advance time to 12:00 so bot claim fix/a is expired while legacy fix/b is still live.
    with gw.raw_github._write(gw.repo) as data:
        data["now"] = "2030-01-01T12:00:00Z"

    # Interrupt the first label write once right after fix/b's release comment is posted.
    drop_first_label_write(gw.raw_github, monkeypatch)
    args_b = {
        "repo": gw.repo,
        "number": 850,
        "holder": {"branch": "fix/b", "machine": "box-b"},
        "reason": "done-b",
    }
    interrupted = gw.client("foreman").call("issue-release", args_b)
    assert not interrupted["success"] and interrupted["error"]["code"] == "GITHUB_UNAVAILABLE"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 850)["labels"]

    # Retry reconciles labels and clears status:in-progress -> status:planned.
    healed = gw.client("foreman").call("issue-release", args_b)
    assert healed["success"] and healed["data"]["changed"] is True
    assert healed["data"]["record"]["label"] == "status:planned"
    assert "status:planned" in gw.raw_github.issue(gw.repo, 850)["labels"]
    assert "status:in-progress" not in gw.raw_github.issue(gw.repo, 850)["labels"]


def test_replaying_superseded_release_after_later_claim_expires_preserves_in_progress(tmp_path):
    """Astra Pass 7 B3: after holder A releases and holder B claims another branch, replaying A's
    release after B's lease expires must NOT replace status:in-progress with status:planned."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "issues": [
                {
                    "number": 890,
                    "title": "Superseded release replay",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
        },
    )
    holder_a = {"branch": "fix/a", "machine": "box-a"}
    holder_b = {"branch": "fix/b", "machine": "box-b"}
    assert gw.client("foreman").call(
        "issue-claim", {"repo": gw.repo, "numbers": [890], "holder": holder_a}
    )["success"]
    rel_a = {"repo": gw.repo, "number": 890, "holder": holder_a, "reason": "done-a"}
    assert gw.client("foreman").call("issue-release", rel_a)["success"]

    # Advance clock slightly so B's claim timestamp is strictly after A's release.
    with gw.raw_github._write(gw.repo) as data:
        data["now"] = "2030-01-01T10:05:00Z"
    assert gw.client("foreman").call(
        "issue-claim", {"repo": gw.repo, "numbers": [890], "holder": holder_b, "lease_hours": 1.0}
    )["success"]

    # Advance clock past B's lease expiry (11:05 -> 12:00).
    with gw.raw_github._write(gw.repo) as data:
        data["now"] = "2030-01-01T12:00:00Z"

    replay_a = gw.client("foreman").call("issue-release", rel_a)
    assert replay_a["success"] and replay_a["data"]["changed"] is False
    assert replay_a["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 890)["labels"]
    claims = gw.client("foreman").call("claim-list", {"repo": gw.repo})["data"]["claims"]
    assert len(claims) == 1 and claims[0]["labelMatches"] is True


def test_release_replay_breaks_same_second_timestamp_ties_by_comment_order(tmp_path, monkeypatch):
    """Astra Pass 8 B3: same-second expired claim followed by release repairs labels on retry,
    while same-second release followed by a later claim preserves status:in-progress."""
    from gateway_test_helper import FakeGatewayHarness

    # Case 1: same-second expired claim (earlier comment) THEN release (later comment) with
    # interrupted label write -> retry MUST clear status:in-progress to status:planned.
    gw1 = FakeGatewayHarness(
        tmp_path / "case1",
        fixture={
            "now": "2030-01-01T12:00:00Z",
            "issues": [
                {
                    "number": 891,
                    "title": "Same-second expired claim then release",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 10,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T12:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/cur", '
                                '"leaseUntil": "2030-01-01T14:00:00Z", "machine": "box-b"} -->'
                            ),
                        },
                        {
                            "id": 11,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T12:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/old", '
                                '"leaseUntil": "2030-01-01T12:00:00Z", "machine": "box-a"} -->'
                            ),
                        },
                    ],
                }
            ],
        },
    )
    drop_first_label_write(gw1.raw_github, monkeypatch)
    rel_cur = {
        "repo": gw1.repo,
        "number": 891,
        "holder": {"branch": "fix/cur", "machine": "box-b"},
        "reason": "done",
    }
    interrupted = gw1.client("foreman").call("issue-release", rel_cur)
    assert not interrupted["success"] and interrupted["error"]["code"] == "GITHUB_UNAVAILABLE"
    healed = gw1.client("foreman").call("issue-release", rel_cur)
    assert healed["success"] and healed["data"]["changed"] is True
    assert healed["data"]["record"]["label"] == "status:planned"
    assert "status:planned" in gw1.raw_github.issue(gw1.repo, 891)["labels"]

    # Case 2: same-second release (earlier comment) THEN later claim (later comment, later expired)
    # -> replay of earlier release MUST NOT clear status:in-progress.
    gw2 = FakeGatewayHarness(
        tmp_path / "case2",
        fixture={
            "now": "2030-01-01T12:00:00Z",
            "issues": [
                {
                    "number": 892,
                    "title": "Same-second release then later expired claim",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 20,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T10:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/a", '
                                '"leaseUntil": "2030-01-01T14:00:00Z", "machine": "box-a"} -->'
                            ),
                        },
                        {
                            "id": 21,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T10:00:00Z",
                            "body": (
                                '<!-- botcore-factory:release {"branch": "fix/a", '
                                '"machine": "box-a", "reason": "done"} -->'
                            ),
                        },
                        {
                            "id": 22,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T10:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/b", '
                                '"leaseUntil": "2030-01-01T11:00:00Z", "machine": "box-b"} -->'
                            ),
                        },
                    ],
                }
            ],
        },
    )
    replay_a = gw2.client("foreman").call(
        "issue-release",
        {
            "repo": gw2.repo,
            "number": 892,
            "holder": {"branch": "fix/a", "machine": "box-a"},
            "reason": "done",
        },
    )
    assert replay_a["success"] and replay_a["data"]["changed"] is False
    assert replay_a["data"]["record"]["label"] == "status:in-progress"
    assert "status:in-progress" in gw2.raw_github.issue(gw2.repo, 892)["labels"]


def test_fake_github_allocates_comment_ids_above_seeded_ids_for_same_second_release(tmp_path):
    """Astra Pass 9 B2: FakeGitHub allocates new comment IDs above any seeded comment ID so a
    same-second issue-release sorts after a high-ID seeded claim and clears claim-list."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "seeded-high-id",
        fixture={
            "now": "2030-01-01T12:00:00Z",
            "issues": [
                {
                    "number": 893,
                    "title": "Seeded high-ID claim released in same second",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 123456,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T12:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/high", '
                                '"leaseUntil": "2030-01-01T14:00:00Z", "machine": "box-a"} -->'
                            ),
                        }
                    ],
                }
            ],
        },
    )
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 893,
            "holder": {"branch": "fix/high", "machine": "box-a"},
            "reason": "done",
        },
    )
    assert rel["success"] and rel["data"]["changed"] is True
    comments = gw.raw_github.comments(gw.repo, 893)
    assert len(comments) == 2
    assert int(comments[-1]["id"]) > 123456
    listed = gw.client("foreman").call("claim-list", {"repo": gw.repo})
    assert listed["success"]
    assert all(c["number"] != 893 for c in listed["data"]["claims"])


def test_fake_github_and_claim_ordering_ignore_non_ascii_digit_comment_ids(tmp_path):
    """Astra Pass 10 I1: a seeded non-ASCII digit comment ID like '²' (where str.isdigit() is
    True but int() raises ValueError) does not crash fake_world, add_comment, or claim ordering."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "unicode-digit-id",
        fixture={
            "now": "2030-01-01T12:00:00Z",
            "issueComments": [{"id": "²", "author": "alice", "at": "2030-01-01T11:00:00Z"}],
            "issues": [
                {
                    "number": 894,
                    "title": "Non-ASCII digit comment id",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": "²",
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T12:00:00Z",
                            "body": (
                                '<!-- botcore-factory:claim {"branch": "fix/sup", '
                                '"leaseUntil": "2030-01-01T14:00:00Z", "machine": "box-a"} -->'
                            ),
                        }
                    ],
                }
            ],
        },
    )
    rel = gw.client("foreman").call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 894,
            "holder": {"branch": "fix/sup", "machine": "box-a"},
            "reason": "done",
        },
    )
    assert rel["success"] and rel["data"]["changed"] is True
    listed = gw.client("foreman").call("claim-list", {"repo": gw.repo})
    assert listed["success"]
    assert all(c["number"] != 894 for c in listed["data"]["claims"])


def test_ref_publish_and_ref_delete_enforce_route_scopes_leases_and_secrets(tmp_path):
    """lushly-dev/afd#3608: ref-publish and ref-delete enforce caller-scoped factory ref rules,
    queue-ref leases, secret scanning, and audit indexing."""
    from gateway_test_helper import FakeGatewayHarness

    head_a = "a" * 40
    head_b = "b" * 40
    gw = FakeGatewayHarness(
        tmp_path / "refs-gw",
        fixture={
            "refs": {
                "refs/heads/main": head_a,
                "refs/heads/feat/x": head_a,
                "refs/factory/queue/feat/x": head_a,
                "refs/factory/handoff/ejected/feat/x": head_a,
                "refs/factory/handoff/branches/feat/x": head_a,
            }
        },
    )

    # /cell and /session can publish refs/factory/inbox/<id> with request.json only.
    for route, req_id in (("cell", "req-cell-1"), ("session", "req-sess-1")):
        ok = gw.client(route).call(
            "ref-publish",
            {
                "repo": gw.repo,
                "ref": f"refs/factory/inbox/{req_id}",
                "files": {"request.json": '{"branch": "feat/x"}'},
                "message": f"Handoff {req_id}",
            },
        )
        assert ok["success"] and ok["data"]["changed"] is True
        # Refused on nested inbox id, handoff status, ejected ref, wrong filename, non-JSON, secret.
        for bad_args, expected_code in (
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/inbox/nested/id",
                    "files": {"request.json": "{}"},
                    "message": "nested",
                },
                "REF_NOT_ALLOWED",
            ),
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/handoff/status",
                    "files": {"status.json": "{}"},
                    "message": "status",
                },
                "REF_NOT_ALLOWED",
            ),
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/handoff/ejected/feat/x",
                    "files": {"ejection.json": "{}"},
                    "message": "eject",
                },
                "REF_NOT_ALLOWED",
            ),
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/inbox/bad-file",
                    "files": {"other.json": "{}"},
                    "message": "wrong file",
                },
                "VALIDATION_ERROR",
            ),
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/inbox/bad-json",
                    "files": {"request.json": "[1, 2, 3]"},
                    "message": "not object",
                },
                "VALIDATION_ERROR",
            ),
            (
                {
                    "repo": gw.repo,
                    "ref": "refs/factory/inbox/secret",
                    "files": {"request.json": '{"body": "ghp_' + "A" * 40 + '"}'},
                    "message": "secret",
                },
                "SECRET_IN_BODY",
            ),
        ):
            res = gw.client(route).call("ref-publish", bad_args)
            assert not res["success"] and res["error"]["code"] == expected_code

        # /cell and /session do not expose ref-delete at all.
        del_res = gw.client(route).call(
            "ref-delete",
            {"repo": gw.repo, "ref": "refs/factory/queue/feat/x", "expected_head": head_a},
        )
        assert not del_res["success"]

    # /lane can publish handoff status and ejection refs.
    st_ok = gw.client("lane").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/handoff/status",
            "files": {"status.json": '{"laneHost": "mac-mini"}'},
            "message": "Factory handoff status",
        },
    )
    assert st_ok["success"] and gw.raw_github.ref(gw.repo, "refs/factory/handoff/status")

    ej_ok = gw.client("lane").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/handoff/ejected/feat/x",
            "files": {"ejection.json": '{"cause": "test"}', "attempt.log": "failed line\n"},
            "message": "Handoff ejection",
        },
    )
    assert ej_ok["success"]

    # /foreman cannot delete inbox refs, status, or refs/heads/*, but CAN delete queue & ejected.
    for denied_ref in (
        "refs/factory/inbox/req-cell-1",
        "refs/factory/handoff/status",
        "refs/heads/feat/x",
    ):
        denied = gw.client("foreman").call("ref-delete", {"repo": gw.repo, "ref": denied_ref})
        assert not denied["success"] and denied["error"]["code"] == "REF_NOT_ALLOWED"

    # Queue deletion requires expected_head and enforces the lease.
    no_lease = gw.client("lane").call(
        "ref-delete", {"repo": gw.repo, "ref": "refs/factory/queue/feat/x"}
    )
    assert not no_lease["success"] and no_lease["error"]["code"] == "VALIDATION_ERROR"

    stale = gw.client("foreman").call(
        "ref-delete",
        {"repo": gw.repo, "ref": "refs/factory/queue/feat/x", "expected_head": head_b},
    )
    assert not stale["success"] and stale["error"]["code"] == "HEAD_MOVED"
    assert gw.raw_github.ref(gw.repo, "refs/factory/queue/feat/x") == head_a

    deleted = gw.client("foreman").call(
        "ref-delete",
        {"repo": gw.repo, "ref": "refs/factory/queue/feat/x", "expected_head": head_a},
    )
    assert deleted["success"] and deleted["data"]["deleted"] is True
    assert gw.raw_github.ref(gw.repo, "refs/factory/queue/feat/x") is None

    # Idempotent no-op when already absent (spends no write budget).
    before_writes = len(gw.state.get("writes", []))
    again = gw.client("foreman").call(
        "ref-delete",
        {"repo": gw.repo, "ref": "refs/factory/queue/feat/x", "expected_head": head_a},
    )
    assert (
        again["success"] and again["data"]["deleted"] is False and again["data"]["changed"] is False
    )
    assert len(gw.state.get("writes", [])) == before_writes

    # /lane and /owner delete inbox refs but never refs/heads/*, refs/tags/*, or handoff/status.
    inb_del = gw.client("lane").call(
        "ref-delete", {"repo": gw.repo, "ref": "refs/factory/inbox/req-cell-1"}
    )
    assert inb_del["success"] and inb_del["data"]["deleted"] is True
    for route in ("lane", "owner"):
        for protected_or_disallowed in (
            "refs/heads/feat/x",
            "refs/tags/v1.0.0",
            "refs/factory/handoff/status",
        ):
            refused = gw.client(route).call(
                "ref-delete", {"repo": gw.repo, "ref": protected_or_disallowed}
            )
            assert not refused["success"] and refused["error"]["code"] == "REF_NOT_ALLOWED"

    # branch-push to refs/factory/handoff/branches/* still enforces owner-author _credit().
    from botcore_factory.gateway.harness import ROUTE_ACTORS

    non_owner_sha = "c" * 40
    gw.state.put(
        "uploads",
        {
            "upload-non-owner": {
                "repo": gw.repo,
                "route": "lane",
                "by": ROUTE_ACTORS["lane"].id,
                "heads": [non_owner_sha],
                "commits": [{"sha": non_owner_sha, "authorEmail": "agent@example.org"}],
                "expiresAt": "2030-01-01T13:00:00Z",
            }
        },
    )
    bad_author = gw.client("lane").call(
        "branch-push",
        {
            "repo": gw.repo,
            "ref": "refs/factory/handoff/branches/feat/x",
            "head": non_owner_sha,
            "bundle": "upload-non-owner",
        },
    )
    assert not bad_author["success"] and bad_author["error"]["code"] == "COMMIT_AUTHOR_NOT_OWNER"

    # Audit indexes ref-publish and ref-delete by ref target.
    audit = gw.client("owner").call("gateway-audit", {"repo": gw.repo})
    assert audit["success"]
    commands = {row["command"] for row in audit["data"]["entries"]}
    assert {"ref-publish", "ref-delete"} <= commands
    targets = {row.get("target") for row in audit["data"]["entries"]}
    assert "refs/factory/queue/feat/x" in targets
    assert "refs/factory/inbox/req-cell-1" in targets


def test_ref_publish_scans_decoded_json_strings_for_escaped_secrets(tmp_path):
    """Astra Pass 1 B1 (#3608): JSON unicode escapes in keys/values cannot bypass secret rules."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "escaped-secret")
    # Escape 'g' as \u0067 so the raw JSON text does not match \bghp_...
    escaped_val = '{"body": "\\u0067hp_' + "A" * 40 + '"}'
    res_val = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-esc-val",
            "files": {"request.json": escaped_val},
            "message": "escaped value",
        },
    )
    assert not res_val["success"] and res_val["error"]["code"] == "SECRET_IN_BODY"

    escaped_key = '{"\\u0067hp_' + "B" * 40 + '": "ok"}'
    res_key = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-esc-key",
            "files": {"request.json": escaped_key},
            "message": "escaped key",
        },
    )
    assert not res_key["success"] and res_key["error"]["code"] == "SECRET_IN_BODY"


def test_ref_publish_enforces_configured_body_max_bytes_and_per_file_limits(tmp_path):
    """Astra Pass 1 B3 & Opus Pass 1 B2 (#3608): ref-publish enforces config.bodyMaxBytes across
    request.json, status.json, ejection.json, and attempt.log."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "small-limit", config_extra={"bodyMaxBytes": 128})
    big_val = "x" * 140
    for route, ref, files in (
        ("cell", "refs/factory/inbox/req-big", {"request.json": f'{{"body": "{big_val}"}}'}),
        ("lane", "refs/factory/handoff/status", {"status.json": f'{{"note": "{big_val}"}}'}),
        (
            "lane",
            "refs/factory/handoff/ejected/feat/x",
            {"ejection.json": f'{{"detail": "{big_val}"}}'},
        ),
        (
            "lane",
            "refs/factory/handoff/ejected/feat/x",
            {"ejection.json": '{"cause": "test"}', "attempt.log": big_val},
        ),
    ):
        res = gw.client(route).call(
            "ref-publish",
            {"repo": gw.repo, "ref": ref, "files": files, "message": "too big"},
        )
        assert not res["success"] and res["error"]["code"] == "BODY_TOO_LARGE"

    # Also verify each per-file ceiling independently when bodyMaxBytes sits above all of them.
    gw_high = FakeGatewayHarness(tmp_path / "high-limit", config_extra={"bodyMaxBytes": 1_000_000})
    for route, ref, files in (
        (
            "cell",
            "refs/factory/inbox/req-cap",
            {"request.json": '{"body": "' + ("a" * (512 * 1024 + 1)) + '"}'},
        ),
        (
            "lane",
            "refs/factory/handoff/status",
            {"status.json": '{"note": "' + ("a" * (512 * 1024 + 1)) + '"}'},
        ),
        (
            "lane",
            "refs/factory/handoff/ejected/feat/x",
            {"ejection.json": '{"detail": "' + ("a" * (256 * 1024 + 1)) + '"}'},
        ),
        (
            "lane",
            "refs/factory/handoff/ejected/feat/x",
            {"ejection.json": '{"cause": "test"}', "attempt.log": "a" * (300 * 1024 + 1)},
        ),
    ):
        res = gw_high.client(route).call(
            "ref-publish",
            {"repo": gw_high.repo, "ref": ref, "files": files, "message": "over file cap"},
        )
        assert not res["success"] and res["error"]["code"] == "BODY_TOO_LARGE"


def test_ref_publish_rejects_non_finite_json_constants(tmp_path):
    """Astra Pass 1 B4 (#3608): NaN and Infinity are rejected with VALIDATION_ERROR."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "non-finite")
    for payload in ('{"x": NaN}', '{"x": Infinity}', '{"x": -Infinity}'):
        res = gw.client("cell").call(
            "ref-publish",
            {
                "repo": gw.repo,
                "ref": "refs/factory/inbox/req-nan",
                "files": {"request.json": payload},
                "message": "non-finite",
            },
        )
        assert not res["success"] and res["error"]["code"] == "VALIDATION_ERROR"


def test_ref_publish_rejects_leading_hyphen_inbox_id(tmp_path):
    """Astra Pass 1 B5 (#3608): inbox IDs starting with '-' are refused at publication time so
    cleanup never gets stuck on an un-deletable ref."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "leading-hyphen")
    res = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/-bad-id",
            "files": {"request.json": '{"branch": "fix/a"}'},
            "message": "leading hyphen",
        },
    )
    assert not res["success"] and res["error"]["code"] == "REF_NOT_ALLOWED"


def test_ref_publish_rejects_reserved_markers_via_check_text(tmp_path):
    """Opus Pass 1 I2 (#3608): request.json and status.json reject gateway reserved markers via
    secrets.check_text while attempt.log may quote markers from failing test output."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "reserved-marker")
    marker_str = "<!-- botcore-factory:claim {} -->"
    res = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-marker",
            "files": {"request.json": f'{{"body": "{marker_str}"}}'},
            "message": "marker",
        },
    )
    assert not res["success"] and res["error"]["code"] == "RESERVED_MARKER"

    ok_log = gw.client("lane").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/handoff/ejected/feat/x",
            "files": {
                "ejection.json": '{"cause": "tests-failed"}',
                "attempt.log": f"AssertionError: {marker_str}\n",
            },
            "message": "ejection with quoted marker",
        },
    )
    assert ok_log["success"]


def test_ref_publish_rejects_duplicate_json_keys_at_any_depth(tmp_path):
    """Astra Pass 2 B3 (#3608): duplicate JSON keys cannot smuggle a secret past decoded scans."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "dup-keys")
    secret_val = "\\u0067hp_" + "A" * 40
    for payload in (
        f'{{"a": "{secret_val}", "a": "benign"}}',
        f'{{"outer": {{"inner": "{secret_val}", "inner": "benign"}}}}',
    ):
        res = gw.client("cell").call(
            "ref-publish",
            {
                "repo": gw.repo,
                "ref": "refs/factory/inbox/req-dup",
                "files": {"request.json": payload},
                "message": "duplicate key",
            },
        )
        assert not res["success"] and res["error"]["code"] == "VALIDATION_ERROR"


def test_ref_publish_duplicate_key_error_omits_decoded_secret_key(tmp_path):
    """Astra Pass 3 B3 (#3608): an escaped credential used as a duplicate JSON key is never
    echoed back in the VALIDATION_ERROR response."""
    import json

    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "dup-secret-key")
    decoded_secret = "ghp_" + "Z" * 40
    escaped_key = "\\u0067hp_" + "Z" * 40
    payload = f'{{"{escaped_key}": 1, "{escaped_key}": 2}}'
    res = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-dup-secret",
            "files": {"request.json": payload},
            "message": "duplicate secret key",
        },
    )
    assert not res["success"] and res["error"]["code"] == "VALIDATION_ERROR"
    assert decoded_secret not in json.dumps(res)


def test_ref_publish_rejects_unpaired_utf16_surrogates_with_validation_error(tmp_path):
    """Astra Pass 2 B4 (#3608): unpaired UTF-16 surrogates in decoded JSON keys or values return
    VALIDATION_ERROR rather than crashing check_text with UnicodeEncodeError."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "surrogate")
    for payload in ('{"note": "\\ud800"}', '{"\\ud800": "ok"}'):
        res = gw.client("cell").call(
            "ref-publish",
            {
                "repo": gw.repo,
                "ref": "refs/factory/inbox/req-surrogate",
                "files": {"request.json": payload},
                "message": "unpaired surrogate",
            },
        )
        assert not res["success"] and res["error"]["code"] == "VALIDATION_ERROR"


def test_ref_publish_binds_inbox_session_mode_to_authenticated_route(tmp_path):
    """Opus Pass 1 I4 / Astra Pass 1 B2 (#3467): /cell cannot publish session=true inbox
    requests, callers cannot spoof gatewayRoute, and the gateway stamps gatewayRoute from the
    authenticated route."""
    import json

    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "route-bind")
    cell_sess = gw.client("cell").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-cell-spoof",
            "files": {"request.json": '{"branch": "feat/x", "session": true}'},
            "message": "spoof session",
        },
    )
    assert not cell_sess["success"] and cell_sess["error"]["code"] == "FORBIDDEN"

    spoof_route = gw.client("session").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-route-spoof",
            "files": {
                "request.json": '{"branch": "feat/x", "session": true, "gatewayRoute": "owner"}'
            },
            "message": "spoof route",
        },
    )
    assert not spoof_route["success"] and spoof_route["error"]["code"] == "FORBIDDEN"

    ok = gw.client("session").call(
        "ref-publish",
        {
            "repo": gw.repo,
            "ref": "refs/factory/inbox/req-sess-ok",
            "files": {"request.json": '{"branch": "feat/x", "session": true}'},
            "message": "valid session",
        },
    )
    assert ok["success"]
    stored = json.loads(
        gw.world_data()["refFiles"]["refs/factory/inbox/req-sess-ok"]["request.json"]
    )
    assert stored["gatewayRoute"] == "session"
    assert stored["session"] is True


def test_workflow_rerun_route_restrictions_and_guards(tmp_path):
    """#3609: workflow-rerun is served on /lane and /owner only, rejects booleans, enforces
    open bot-authored PRs, exact head, pull_request run membership, latest-run and eligibility
    guards atomically before posting any rerun, skips live runs idempotently, and audits under
    pr#<n>."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.gateway.commands import ROUTES

    assert "workflow-rerun" in ROUTES["lane"] and "workflow-rerun" in ROUTES["owner"]
    for forbidden in ("cell", "session", "foreman", "heartbeat"):
        assert "workflow-rerun" not in ROUTES[forbidden]

    head = "a" * 40
    other_head = "b" * 40
    gw = FakeGatewayHarness(
        tmp_path / "wf-rerun",
        fixture={
            "pullRequests": [
                {
                    "number": 51,
                    "state": "open",
                    "branch": "fix/bot",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                },
                {
                    "number": 52,
                    "state": "open",
                    "branch": "fix/human",
                    "head": head,
                    "author": "owner",
                },
                {
                    "number": 53,
                    "state": "closed",
                    "branch": "fix/closed",
                    "head": head,
                    "author": "factory-bot[bot]",
                },
                {
                    "number": 54,
                    "state": "merged",
                    "branch": "fix/merged",
                    "head": head,
                    "author": "factory-bot[bot]",
                },
            ],
            "workflowRuns": [
                # Cancelled sibling workflow 1 on PR 51.
                {
                    "id": 150,
                    "workflowId": 1,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [51],
                },
                # Superseded older run of workflow 2 + newer passing run of workflow 2.
                {
                    "id": 160,
                    "workflowId": 2,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [51],
                },
                {
                    "id": 161,
                    "workflowId": 2,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "runAttempt": 1,
                    "pullRequests": [51],
                },
                # Failed required check workflow 3 (eligible via #3501 with sibling 150 cancelled).
                {
                    "id": 200,
                    "workflowId": 3,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [51],
                },
                # Non-PR push workflow run on same head.
                {
                    "id": 250,
                    "workflowId": 4,
                    "headSha": head,
                    "event": "push",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [],
                },
                # Another PR's cancelled run on same head.
                {
                    "id": 260,
                    "workflowId": 5,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [52],
                },
            ],
        },
    )
    lane = gw.client("lane")

    # Non-bot PR -> NOT_GATEWAY_PR.
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 52, "head": head, "run_ids": [260]}
    )
    assert not res["success"] and res["error"]["code"] == "NOT_GATEWAY_PR"

    # Closed and merged PRs -> PR_CLOSED.
    for pr_num in (53, 54):
        res = lane.call(
            "workflow-rerun", {"repo": gw.repo, "number": pr_num, "head": head, "run_ids": [150]}
        )
        assert not res["success"] and res["error"]["code"] == "PR_CLOSED"

    # Stale head -> HEAD_MOVED.
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": other_head, "run_ids": [150]}
    )
    assert not res["success"] and res["error"]["code"] == "HEAD_MOVED"

    # Non-pull_request event -> WORKFLOW_RUN_NOT_FOUND.
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [250]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_FOUND"

    # Another PR's run -> WORKFLOW_RUN_MISMATCH.
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [260]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_MISMATCH"

    # Superseded older run -> WORKFLOW_RUN_SUPERSEDED.
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [160]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_SUPERSEDED"

    # Atomic pre-validation: batch [150 (valid), 161 (success)] refuses WITHOUT rerunning 150!
    res = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [150, 161]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
    assert gw.world_data().get("reranWorkflows", []) == []

    # StrictInt rejects booleans in run_ids and number.
    bad_bool = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [True]}
    )
    assert not bad_bool["success"]

    # Valid #3501 batch [150, 200, 150] deduplicates in order and reruns [150, 200].
    ok = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [150, 200, 150]}
    )
    assert ok["success"]
    assert ok["data"] == {
        "number": 51,
        "head": head,
        "rerun": [150, 200],
        "skipped": [],
        "changed": True,
    }
    assert gw.world_data()["reranWorkflows"] == [150, 200]

    # Idempotent retry while both runs are queued skips them without re-posting or spending budget.
    retry = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 51, "head": head, "run_ids": [150, 200]}
    )
    assert retry["success"]
    assert retry["data"] == {
        "number": 51,
        "head": head,
        "rerun": [],
        "skipped": [150, 200],
        "changed": False,
    }
    assert gw.world_data()["reranWorkflows"] == [150, 200]

    # gateway-audit indexes workflow-rerun under pr#51.
    audit = gw.client("owner").call("gateway-audit", {"repo": gw.repo, "pr": 51})
    assert audit["success"]
    assert any(entry["command"] == "workflow-rerun" for entry in audit["data"]["entries"])


def test_workflow_rerun_refuses_unaccompanied_or_real_failure(tmp_path):
    """#3609 (Astra Pass 2 B5): a failed required-check workflow with an owned ci-ok check is
    still refused WORKFLOW_RUN_NOT_RERUNNABLE by the sibling guard when only a passing attempt-1
    sibling exists or when another sibling workflow also failed."""
    from gateway_test_helper import FakeGatewayHarness

    head = "c" * 40
    owned_ci_ok = [
        {
            "id": 10,
            "name": "ci-ok",
            "status": "completed",
            "conclusion": "failure",
            "checkSuiteId": 2000,
            "queuedAt": "2030-01-01T09:01:00Z",
            "detailsUrl": "https://github.com/o/r/actions/runs/20/job/1",
        }
    ]
    # Case 1: owned failed ci-ok with only a passing run_attempt=1 sibling (sibling guard refuses).
    gw1 = FakeGatewayHarness(
        tmp_path / "real-fail-1",
        fixture={
            "pullRequests": [
                {
                    "number": 61,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": owned_ci_ok,
                }
            ],
            "workflowRuns": [
                {
                    "id": 10,
                    "workflowId": 1,
                    "checkSuiteId": 1000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "runAttempt": 1,
                    "pullRequests": [61],
                },
                {
                    "id": 20,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [61],
                },
            ],
        },
    )
    r1 = gw1.client("lane").call(
        "workflow-rerun", {"repo": gw1.repo, "number": 61, "head": head, "run_ids": [20]}
    )
    assert not r1["success"] and r1["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"

    # Case 2: owned failed ci-ok alongside BOTH a cancelled sibling AND a separate failing sibling.
    gw2 = FakeGatewayHarness(
        tmp_path / "real-fail-2",
        fixture={
            "pullRequests": [
                {
                    "number": 62,
                    "state": "open",
                    "branch": "fix/b",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": owned_ci_ok,
                }
            ],
            "workflowRuns": [
                {
                    "id": 10,
                    "workflowId": 1,
                    "checkSuiteId": 1000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [62],
                },
                {
                    "id": 15,
                    "workflowId": 2,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [62],
                },
                {
                    "id": 20,
                    "workflowId": 3,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [62],
                },
            ],
        },
    )
    r2 = gw2.client("lane").call(
        "workflow-rerun", {"repo": gw2.repo, "number": 62, "head": head, "run_ids": [10, 20]}
    )
    assert not r2["success"] and r2["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
    assert gw2.world_data().get("reranWorkflows", []) == []


def test_github_app_workflow_runs_and_rerun_http_handling(tmp_path):
    """#3609 (Astra I1, Opus I3): GitHubApp.workflow_runs sends head_sha & event=pull_request,
    follows Link pagination and preserves timestamps; GitHubApp.rerun_workflow adds the Actions:
    Write hint only for permission/integration denials, never for non-permission 403s."""
    import httpx

    from botcore_factory.gateway.github import GitHubRefused
    from botcore_factory.gateway.github_app import GitHubApp

    head = "d" * 40
    seen: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, str(request.url)))
        if request.method == "POST" and request.url.path.endswith("/access_tokens"):
            return httpx.Response(
                201, json={"token": "ghs_test", "expires_at": "2099-01-01T00:00:00Z"}
            )
        if request.method == "GET" and request.url.path == "/repos/o/r/actions/runs":
            page = request.url.params.get("page")
            if page != "2":
                assert request.url.params.get("head_sha") == head
                assert request.url.params.get("event") == "pull_request"
                next_url = (
                    f"https://api.github.com/repos/o/r/actions/runs"
                    f"?head_sha={head}&event=pull_request&per_page=100&page=2"
                )
                return httpx.Response(
                    200,
                    headers={"Link": f'<{next_url}>; rel="next"'},
                    json={
                        "workflow_runs": [
                            {
                                "id": 77,
                                "workflow_id": 5,
                                "check_suite_id": 500,
                                "path": ".github/workflows/ci.yml",
                                "head_sha": head,
                                "event": "pull_request",
                                "status": "completed",
                                "conclusion": "cancelled",
                                "run_attempt": 1,
                                "updated_at": "2030-01-01T09:05:00Z",
                                "run_started_at": "2030-01-01T09:00:00Z",
                                "pull_requests": [{"number": 9}],
                            }
                        ]
                    },
                )
            return httpx.Response(
                200,
                json={
                    "workflow_runs": [
                        {
                            "id": 78,
                            "workflow_id": 6,
                            "path": ".github/workflows/ci-ok.yml",
                            "head_sha": head,
                            "event": "pull_request",
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 1,
                            "updated_at": "2030-01-01T09:06:00Z",
                            "run_started_at": "2030-01-01T09:02:00Z",
                            "pull_requests": [{"number": 9}],
                        }
                    ]
                },
            )
        if request.method == "POST" and request.url.path == "/repos/o/r/actions/runs/77/rerun":
            return httpx.Response(201)
        if request.method == "POST" and request.url.path == "/repos/o/r/actions/runs/88/rerun":
            return httpx.Response(403, json={"message": "Resource not accessible by integration"})
        if request.method == "POST" and request.url.path == "/repos/o/r/actions/runs/89/rerun":
            return httpx.Response(403, json={"message": "This workflow run is already in progress"})
        return httpx.Response(404)

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem_text = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("utf-8")
    app = GitHubApp(
        app_id=1,
        installation_id=2,
        private_key=pem_text,
        bot="factory-bot[bot]",
        data_dir=tmp_path,
        transport=httpx.MockTransport(handler),
    )
    runs = app.workflow_runs("o/r", head)
    assert runs == [
        {
            "id": 77,
            "workflowId": 5,
            "checkSuiteId": 500,
            "path": ".github/workflows/ci.yml",
            "headSha": head,
            "event": "pull_request",
            "status": "completed",
            "conclusion": "cancelled",
            "runAttempt": 1,
            "pullRequests": [9],
            "updatedAt": "2030-01-01T09:05:00Z",
            "runStartedAt": "2030-01-01T09:00:00Z",
        },
        {
            "id": 78,
            "workflowId": 6,
            "path": ".github/workflows/ci-ok.yml",
            "headSha": head,
            "event": "pull_request",
            "status": "completed",
            "conclusion": "failure",
            "runAttempt": 1,
            "pullRequests": [9],
            "updatedAt": "2030-01-01T09:06:00Z",
            "runStartedAt": "2030-01-01T09:02:00Z",
        },
    ]
    app.rerun_workflow("o/r", 77)
    with pytest.raises(GitHubRefused, match="grant Actions: Write on the gateway App") as exc:
        app.rerun_workflow("o/r", 88)
    assert exc.value.status == 403
    with pytest.raises(GitHubRefused, match="already in progress") as exc_running:
        app.rerun_workflow("o/r", 89)
    assert exc_running.value.status == 403
    assert "Actions: Write" not in exc_running.value.message


def test_workflow_rerun_refuses_empty_pull_requests_on_target_and_sibling(tmp_path):
    """Astra B1 (#3609): empty pullRequests=[] is never admitted as either a target run or
    sibling evidence, preventing cross-PR reruns when two PRs share a head SHA."""
    from gateway_test_helper import FakeGatewayHarness

    head = "1" * 40
    gw = FakeGatewayHarness(
        tmp_path / "empty-prs",
        fixture={
            "pullRequests": [
                {
                    "number": 71,
                    "state": "open",
                    "branch": "fix/bot",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [71],
                },
            ],
        },
    )
    lane = gw.client("lane")
    # 1. Target with empty pullRequests=[] is refused WORKFLOW_RUN_MISMATCH.
    r_target = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 71, "head": head, "run_ids": [150]}
    )
    assert not r_target["success"] and r_target["error"]["code"] == "WORKFLOW_RUN_MISMATCH"
    # 2. Failed required check whose only cancelled sibling has pullRequests=[] is refused.
    r_sib = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 71, "head": head, "run_ids": [200]}
    )
    assert not r_sib["success"] and r_sib["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
    assert gw.world_data().get("reranWorkflows", []) == []


def test_workflow_rerun_failure_requires_owned_required_check_and_clean_check_runs(tmp_path):
    """Astra B2 (#3609): a failed workflow run is eligible ONLY when it owns the configured
    required check (ci-ok) AND no other check run (including a fail-fast job inside a cancelled
    workflow or an external check) had a real failure."""
    from gateway_test_helper import FakeGatewayHarness

    head = "2" * 40
    # Case 1: failed workflow 200 does NOT own ci-ok (ci-ok is owned by run 300).
    gw1 = FakeGatewayHarness(
        tmp_path / "wrong-owner",
        fixture={
            "pullRequests": [
                {
                    "number": 72,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 3000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/300/job/1",
                        }
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [72],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [72],
                },
            ],
        },
    )
    r1 = gw1.client("lane").call(
        "workflow-rerun", {"repo": gw1.repo, "number": 72, "head": head, "run_ids": [200]}
    )
    assert not r1["success"] and r1["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"

    # Case 2: fail-fast job inside cancelled workflow 150 failed -> refuse rerunning ci-ok 200.
    gw2 = FakeGatewayHarness(
        tmp_path / "fail-fast-job",
        fixture={
            "pullRequests": [
                {
                    "number": 73,
                    "state": "open",
                    "branch": "fix/b",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        },
                        {
                            "id": 11,
                            "name": "Unit tests",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 1500,
                            "queuedAt": "2030-01-01T09:00:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/150/job/2",
                        },
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [73],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [73],
                },
            ],
        },
    )
    r2 = gw2.client("lane").call(
        "workflow-rerun", {"repo": gw2.repo, "number": 73, "head": head, "run_ids": [150, 200]}
    )
    assert not r2["success"] and r2["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
    assert gw2.world_data().get("reranWorkflows", []) == []


def test_workflow_rerun_refuses_stale_sibling_attempt_and_retried_failed_target(tmp_path):
    """Astra B3 & Opus I1 (#3609): passing sibling attempt 2 that finished before ci-ok started
    does not qualify; a failed target already at runAttempt > 1 is refused."""
    from gateway_test_helper import FakeGatewayHarness

    head = "3" * 40
    # Case 1: sibling attempt 2 finished at 08:50, BEFORE ci-ok started at 09:01 -> refused.
    gw1 = FakeGatewayHarness(
        tmp_path / "stale-sibling",
        fixture={
            "pullRequests": [
                {
                    "number": 74,
                    "state": "open",
                    "branch": "fix/stale",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "runAttempt": 2,
                    "updatedAt": "2030-01-01T08:50:00Z",
                    "pullRequests": [74],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [74],
                },
            ],
        },
    )
    r1 = gw1.client("lane").call(
        "workflow-rerun", {"repo": gw1.repo, "number": 74, "head": head, "run_ids": [200]}
    )
    assert not r1["success"] and r1["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"

    # Case 2: sibling attempt 2 finished AFTER ci-ok started, but target 200 already at attempt 2.
    gw2 = FakeGatewayHarness(
        tmp_path / "retried-target",
        fixture={
            "pullRequests": [
                {
                    "number": 75,
                    "state": "open",
                    "branch": "fix/cap",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "runAttempt": 2,
                    "updatedAt": "2030-01-01T09:05:00Z",
                    "pullRequests": [75],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 2,
                    "pullRequests": [75],
                },
            ],
        },
    )
    r2 = gw2.client("lane").call(
        "workflow-rerun", {"repo": gw2.repo, "number": 75, "head": head, "run_ids": [200]}
    )
    assert not r2["success"] and r2["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"


def test_workflow_rerun_spends_per_run_budget_atomically(tmp_path):
    """Astra B4 & Opus I2 (#3609): a batch reserves len(to_rerun) hourly writes before posting
    any rerun; a 2-run batch with 1 allowance left refuses WRITE_BUDGET_EXCEEDED and posts none."""
    from gateway_test_helper import FakeGatewayHarness

    head = "4" * 40
    gw = FakeGatewayHarness(
        tmp_path / "budget-cap",
        fixture={
            "pullRequests": [
                {
                    "number": 76,
                    "state": "open",
                    "branch": "fix/budget",
                    "head": head,
                    "author": "factory-bot[bot]",
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [76],
                },
                {
                    "id": 160,
                    "workflowId": 2,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [76],
                },
            ],
        },
    )
    gw.config.writes_per_hour["lane"] = 1
    lane = gw.client("lane")

    refused = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 76, "head": head, "run_ids": [150, 160]}
    )
    assert not refused["success"] and refused["error"]["code"] == "WRITE_BUDGET_EXCEEDED"
    assert gw.world_data().get("reranWorkflows", []) == []

    # With budget 2, the 2-run batch succeeds and spends 2; an all-skipped retry spends 0.
    gw.config.writes_per_hour["lane"] = 2
    ok = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 76, "head": head, "run_ids": [150, 160]}
    )
    assert ok["success"] and ok["data"]["rerun"] == [150, 160]
    retry = lane.call(
        "workflow-rerun", {"repo": gw.repo, "number": 76, "head": head, "run_ids": [150, 160]}
    )
    assert retry["success"] and retry["data"]["changed"] is False
    assert retry["data"]["skipped"] == [150, 160]


def test_workflow_rerun_refuses_spoofed_details_url_without_matching_check_suite_id(tmp_path):
    """Astra Pass 2 B2 (#3609): ownership uses GitHub-issued check_suite_id, never trusting a
    publisher-supplied details_url pointing at the target workflow run."""
    from gateway_test_helper import FakeGatewayHarness

    head = "5" * 40
    gw = FakeGatewayHarness(
        tmp_path / "spoof-url",
        fixture={
            "pullRequests": [
                {
                    "number": 81,
                    "state": "open",
                    "branch": "fix/spoof",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 9999,
                            "queuedAt": "2030-01-01T09:01:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [81],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [81],
                },
            ],
        },
    )
    res = gw.client("lane").call(
        "workflow-rerun", {"repo": gw.repo, "number": 81, "head": head, "run_ids": [200]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"


def test_workflow_rerun_evaluates_other_suite_failing_check_with_required_name(tmp_path):
    """Astra Pass 2 B3 (#3609): a separate failing check also named ci-ok in another check suite
    still vetoes recovery even when the target workflow's ci-ok is newer."""
    from gateway_test_helper import FakeGatewayHarness

    head = "6" * 40
    gw = FakeGatewayHarness(
        tmp_path / "other-suite-ci-ok",
        fixture={
            "pullRequests": [
                {
                    "number": 82,
                    "state": "open",
                    "branch": "fix/other-ci-ok",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 9999,
                            "queuedAt": "2030-01-01T09:00:00Z",
                        },
                        {
                            "id": 11,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 2000,
                            "queuedAt": "2030-01-01T09:05:00Z",
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                        },
                    ],
                }
            ],
            "workflowRuns": [
                {
                    "id": 150,
                    "workflowId": 1,
                    "checkSuiteId": 1500,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [82],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [82],
                },
            ],
        },
    )
    res = gw.client("lane").call(
        "workflow-rerun", {"repo": gw.repo, "number": 82, "head": head, "run_ids": [150, 200]}
    )
    assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
    assert gw.world_data().get("reranWorkflows", []) == []


def test_workflow_rerun_refuses_missing_or_unparseable_timestamps_on_passing_sibling_retry(
    tmp_path,
):
    """Astra Pass 2 B4 (#3609): a completed passing sibling retry requires two valid comparable
    timestamps; missing or unparseable timestamps must fail closed."""
    from gateway_test_helper import FakeGatewayHarness

    head = "7" * 40
    for idx, (sib_ts, target_ts) in enumerate(
        (
            (None, "2030-01-01T09:01:00Z"),
            ("not-a-timestamp", "2030-01-01T09:01:00Z"),
            ("2030-01-01T09:05:00Z", None),
        )
    ):
        gw = FakeGatewayHarness(
            tmp_path / f"missing-ts-{idx}",
            fixture={
                "pullRequests": [
                    {
                        "number": 83 + idx,
                        "state": "open",
                        "branch": f"fix/ts-{idx}",
                        "head": head,
                        "author": "factory-bot[bot]",
                        "checks": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": "completed",
                                "conclusion": "failure",
                                "checkSuiteId": 2000,
                                **({"queuedAt": target_ts} if target_ts else {}),
                                "detailsUrl": "https://github.com/o/r/actions/runs/200/job/1",
                            }
                        ],
                    }
                ],
                "workflowRuns": [
                    {
                        "id": 150,
                        "workflowId": 1,
                        "checkSuiteId": 1500,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "success",
                        "runAttempt": 2,
                        **({"updatedAt": sib_ts} if sib_ts else {}),
                        "pullRequests": [83 + idx],
                    },
                    {
                        "id": 200,
                        "workflowId": 2,
                        "checkSuiteId": 2000,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "failure",
                        "runAttempt": 1,
                        "pullRequests": [83 + idx],
                    },
                ],
            },
        )
        res = gw.client("lane").call(
            "workflow-rerun",
            {"repo": gw.repo, "number": 83 + idx, "head": head, "run_ids": [200]},
        )
        assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"


def test_workflow_rerun_refuses_conflicting_run_id_in_details_url_with_query_or_fragment(tmp_path):
    """Astra Pass 3 B3 (#3609): URL path parsing extracts run IDs even when followed directly by
    a query string or fragment, refusing a conflicting run ID even when checkSuiteId matches."""
    from gateway_test_helper import FakeGatewayHarness

    head = "8" * 40
    for idx, url in enumerate(
        (
            "https://github.com/o/r/actions/runs/999?check_suite_focus=true",
            "https://github.com/o/r/actions/runs/999#step:3:1",
        )
    ):
        gw = FakeGatewayHarness(
            tmp_path / f"conflict-url-{idx}",
            fixture={
                "pullRequests": [
                    {
                        "number": 90 + idx,
                        "state": "open",
                        "branch": f"fix/url-{idx}",
                        "head": head,
                        "author": "factory-bot[bot]",
                        "checks": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": "completed",
                                "conclusion": "failure",
                                "checkSuiteId": 2000,
                                "queuedAt": "2030-01-01T09:01:00Z",
                                "detailsUrl": url,
                            }
                        ],
                    }
                ],
                "workflowRuns": [
                    {
                        "id": 150,
                        "workflowId": 1,
                        "checkSuiteId": 1500,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "cancelled",
                        "runAttempt": 1,
                        "pullRequests": [90 + idx],
                    },
                    {
                        "id": 200,
                        "workflowId": 2,
                        "checkSuiteId": 2000,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "failure",
                        "runAttempt": 1,
                        "pullRequests": [90 + idx],
                    },
                ],
            },
        )
        res = gw.client("lane").call(
            "workflow-rerun",
            {"repo": gw.repo, "number": 90 + idx, "head": head, "run_ids": [200]},
        )
        assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
        assert gw.world_data().get("reranWorkflows", []) == []


def test_github_app_check_shape_preserves_html_url_and_policy_refuses_conflicting_run(tmp_path):
    """Astra Pass 4 B3 (#3609): GitHubApp.check_runs preserves both detailsUrl and htmlUrl so a
    non-Actions details_url never masks a conflicting run ID in html_url."""
    import httpx
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.gateway.github_app import GitHubApp

    head = "9" * 40
    for idx, details_url in enumerate(
        (
            "https://external.example/status/10",
            "https://github.com/o/r/actions/runs/200/job/1",
        )
    ):

        def handler(request: httpx.Request, *, _details: str = details_url) -> httpx.Response:
            if request.method == "POST" and request.url.path.endswith("/access_tokens"):
                return httpx.Response(
                    201, json={"token": "ghs_test", "expires_at": "2099-01-01T00:00:00Z"}
                )
            if (
                request.method == "GET"
                and request.url.path == f"/repos/o/r/commits/{head}/check-runs"
            ):
                return httpx.Response(
                    200,
                    json={
                        "check_runs": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": "completed",
                                "conclusion": "failure",
                                "started_at": "2030-01-01T09:01:00Z",
                                "completed_at": "2030-01-01T09:02:00Z",
                                "app": {"slug": "github-actions"},
                                "check_suite": {"id": 2000},
                                "details_url": _details,
                                "html_url": "https://github.com/o/r/actions/runs/999/job/1",
                            }
                        ]
                    },
                )
            return httpx.Response(404)

        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem_text = key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode("utf-8")
        app = GitHubApp(
            app_id=1,
            installation_id=2,
            private_key=pem_text,
            bot="factory-bot[bot]",
            data_dir=tmp_path / f"app-{idx}",
            transport=httpx.MockTransport(handler),
        )
        normalized = app.check_runs("o/r", head)
        assert len(normalized) == 1
        assert normalized[0]["detailsUrl"] == details_url
        assert normalized[0]["htmlUrl"] == "https://github.com/o/r/actions/runs/999/job/1"

        gw = FakeGatewayHarness(
            tmp_path / f"adapter-to-policy-{idx}",
            repo="o/r",
            fixture={
                "pullRequests": [
                    {
                        "number": 95 + idx,
                        "state": "open",
                        "branch": f"fix/html-url-{idx}",
                        "head": head,
                        "author": "factory-bot[bot]",
                        "checks": normalized,
                    }
                ],
                "workflowRuns": [
                    {
                        "id": 150,
                        "workflowId": 1,
                        "checkSuiteId": 1500,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "cancelled",
                        "runAttempt": 1,
                        "pullRequests": [95 + idx],
                    },
                    {
                        "id": 200,
                        "workflowId": 2,
                        "checkSuiteId": 2000,
                        "headSha": head,
                        "event": "pull_request",
                        "status": "completed",
                        "conclusion": "failure",
                        "runAttempt": 1,
                        "pullRequests": [95 + idx],
                    },
                ],
            },
        )
        res = gw.client("lane").call(
            "workflow-rerun",
            {"repo": gw.repo, "number": 95 + idx, "head": head, "run_ids": [200]},
        )
        assert not res["success"] and res["error"]["code"] == "WORKFLOW_RUN_NOT_RERUNNABLE"
        assert gw.world_data().get("reranWorkflows", []) == []


def test_issue_claim_ends_pre_close_lease_on_reopened_issue(tmp_path):
    """Astra B2 (#3468): GitHub's ClosedEvent timestamp ends every pre-close claim so reopening an
    issue within the old lease allows another branch to claim it immediately."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "reopened-claim",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", "status:in-progress", "status:triage"],
            "issues": [
                {
                    "number": 501,
                    "title": "Close then reopen",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
        },
    )
    session = gw.client("session")
    claimed = session.call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [501],
            "holder": {"branch": "fix/first", "machine": "laptop"},
        },
    )
    assert claimed["success"]

    # Simulate issue closed at 10:30 (clear-closed-claim workflow posts github-actions[bot]
    # comment and drops status:in-progress), then reopened at 11:00 while fix/first's lease
    # is unexpired.
    with gw.raw_github._write(gw.repo) as data:
        issue = data["issues"][0]
        issue["lastClosedAt"] = "2030-01-01T10:30:00Z"
        issue["labels"] = []
        issue["comments"].append(
            {
                "id": 999,
                "author": "github-actions[bot]",
                "at": "2030-01-01T10:30:05Z",
                "body": "<!-- botcore-factory:release {} -->\nReleased all claims: issue closed",
            }
        )
        data["now"] = "2030-01-01T11:00:00Z"

    got = session.call("issue-get", {"repo": gw.repo, "number": 501})
    assert got["success"] and "claim" not in got["data"]
    listed = session.call("claim-list", {"repo": gw.repo})
    assert listed["success"] and listed["data"]["claims"] == []

    # Another branch can claim the reopened issue right away; its post-close claim holds normally.
    reclaimed = session.call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [501],
            "holder": {"branch": "fix/second", "machine": "workstation"},
        },
    )
    assert reclaimed["success"]
    after = session.call("issue-get", {"repo": gw.repo, "number": 501})
    assert after["success"] and after["data"]["claim"]["holder"] == {
        "branch": "fix/second",
        "machine": "workstation",
    }

    # Verify GitHubApp._issue_shape extracts lastClosedAt from ClosedEvent timelineItems (and
    # falls back to closedAt while the issue is closed).
    from botcore_factory.gateway.github_app import GitHubApp

    shaped_reopened = GitHubApp.__new__(GitHubApp)._issue_shape(
        gw.repo,
        {
            "number": 501,
            "title": "Reopened",
            "body": "",
            "state": "OPEN",
            "closedAt": None,
            "authorAssociation": "OWNER",
            "author": {"__typename": "User", "login": "owner"},
            "labels": {"nodes": []},
            "assignees": {"nodes": []},
            "comments": {"pageInfo": {"hasPreviousPage": False}, "nodes": []},
            "timelineItems": {"nodes": [{"createdAt": "2030-01-01T10:30:00Z"}]},
        },
    )
    assert shaped_reopened["lastClosedAt"] == "2030-01-01T10:30:00Z"

    # While an issue is still CLOSED with status:in-progress attached, issue-release by the
    # holder still recognizes the claim and cleans up status:in-progress.
    with gw.raw_github._write(gw.repo) as data:
        issue = data["issues"][0]
        issue["state"] = "closed"
        issue["lastClosedAt"] = "2030-01-01T11:30:00Z"
    closed_rel = session.call(
        "issue-release",
        {
            "repo": gw.repo,
            "number": 501,
            "holder": {"branch": "fix/second", "machine": "workstation"},
            "reason": "issue closed",
        },
    )
    assert closed_rel["success"]
    assert "status:in-progress" not in gw.raw_github.issue(gw.repo, 501)["labels"]


def test_issue_release_restores_prior_status_disposition_including_deferred_and_triage(tmp_path):
    """Astra B7 (#3468): claiming a status:deferred or unprofiled status:triage issue records its
    replaced status and restores it on release (including on a retry after a failed label write)."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "restore-status",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": [
                "status:planned",
                "status:deferred",
                "status:triage",
                "status:in-progress",
                "execution:bounded",
            ],
            "issues": [
                {
                    "number": 601,
                    "title": "Deferred issue",
                    "state": "open",
                    "labels": ["status:deferred", "execution:bounded"],
                },
                {
                    "number": 602,
                    "title": "Untriaged issue",
                    "state": "open",
                    "labels": ["status:triage"],
                },
            ],
        },
    )
    session = gw.client("session")
    holder = {"branch": "fix/wip", "machine": "laptop"}
    assert session.call("issue-claim", {"repo": gw.repo, "numbers": [601, 602], "holder": holder})[
        "success"
    ]
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 601)["labels"]
    assert "status:deferred" not in gw.raw_github.issue(gw.repo, 601)["labels"]

    r1 = session.call(
        "issue-release",
        {"repo": gw.repo, "number": 601, "holder": holder, "reason": "paused"},
    )
    assert r1["success"] and r1["data"]["record"]["label"] == "status:deferred"
    assert "status:deferred" in gw.raw_github.issue(gw.repo, 601)["labels"]
    assert "status:planned" not in gw.raw_github.issue(gw.repo, 601)["labels"]

    r2 = session.call(
        "issue-release",
        {"repo": gw.repo, "number": 602, "holder": holder, "reason": "needs triage"},
    )
    assert r2["success"] and r2["data"]["record"]["label"] == "status:triage"
    assert "status:triage" in gw.raw_github.issue(gw.repo, 602)["labels"]
    assert "status:planned" not in gw.raw_github.issue(gw.repo, 602)["labels"]

    # Retry after a failed label write (release comment landed, status:in-progress stuck):
    with gw.raw_github._write(gw.repo) as data:
        data["issues"][0]["labels"] = ["status:in-progress", "execution:bounded"]
    retry = session.call(
        "issue-release",
        {"repo": gw.repo, "number": 601, "holder": holder, "reason": "retry cleanup"},
    )
    assert retry["success"] and retry["data"]["changed"] is True
    assert retry["data"]["record"]["label"] == "status:deferred"
    assert "status:deferred" in gw.raw_github.issue(gw.repo, 601)["labels"]


def test_closed_issue_release_retry_strips_in_progress_after_same_branch_reclaim(tmp_path):
    """Astra Pass 3 B3 (#3468): when machine A releases, machine B claims the same branch, the
    issue closes with status:in-progress attached, and machine A retries, the gateway strips
    status:in-progress instead of returning changed=False with the label retained."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "closed-retry-same-branch",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", "status:in-progress"],
            "issues": [
                {
                    "number": 702,
                    "title": "Same-branch handoff then close",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
        },
    )
    session = gw.client("session")
    holder_a = {"branch": "fix/shared", "machine": "box-a"}
    holder_b = {"branch": "fix/shared", "machine": "box-b"}
    assert session.call("issue-claim", {"repo": gw.repo, "numbers": [702], "holder": holder_a})[
        "success"
    ]
    assert session.call(
        "issue-release", {"repo": gw.repo, "number": 702, "holder": holder_a, "reason": "done"}
    )["success"]
    assert session.call("issue-claim", {"repo": gw.repo, "numbers": [702], "holder": holder_b})[
        "success"
    ]
    with gw.raw_github._write(gw.repo) as data:
        data["issues"][0]["state"] = "closed"
        data["issues"][0]["lastClosedAt"] = "2030-01-01T10:30:00Z"

    retry = session.call(
        "issue-release",
        {"repo": gw.repo, "number": 702, "holder": holder_a, "reason": "issue closed"},
    )
    assert retry["success"] and retry["data"]["changed"] is True
    assert "status:in-progress" not in gw.raw_github.issue(gw.repo, 702)["labels"]


def test_renewing_synthetic_claim_without_saved_status_keeps_planned_fallback(tmp_path):
    """Astra Pass 3 B5 (#3468): renewing an existing claim that has no saved prior status and no
    execution:* label preserves the status:planned fallback instead of rewriting it to triage."""
    from gateway_test_helper import FakeGatewayHarness

    claim = (
        'Claimed.\n\n<!-- botcore-factory:claim {"branch": "fix/old", '
        '"leaseUntil": "2030-01-02T10:00:00Z", "machine": "laptop"} -->'
    )
    gw = FakeGatewayHarness(
        tmp_path / "renew-synthetic",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", "status:triage", "status:in-progress"],
            "issues": [
                {
                    "number": 703,
                    "title": "Legacy synthetic claim without execution label",
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "factory-bot[bot]",
                            "at": "2030-01-01T09:00:00Z",
                            "body": claim,
                        }
                    ],
                }
            ],
        },
    )
    session = gw.client("session")
    holder = {"branch": "fix/old", "machine": "laptop"}
    renewed = session.call("issue-claim", {"repo": gw.repo, "numbers": [703], "holder": holder})
    assert renewed["success"] and renewed["data"]["claims"][0]["renewed"] is True

    released = session.call(
        "issue-release", {"repo": gw.repo, "number": 703, "holder": holder, "reason": "done"}
    )
    assert released["success"] and released["data"]["record"]["label"] == "status:planned"
    assert "status:planned" in gw.raw_github.issue(gw.repo, 703)["labels"]
    assert "status:triage" not in gw.raw_github.issue(gw.repo, 703)["labels"]


def test_gateway_audit_ignores_pre_close_lease_after_reopen(tmp_path):
    """Astra Pass 3 B6 (#3468): gateway-audit applies the reopen close cutoff so an outside write
    on a reopened issue whose only claim predates ClosedEvent is not flagged as watched."""
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "audit-reopen",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", "status:in-progress", "priority:1"],
            "issues": [
                {
                    "number": 704,
                    "title": "Reopened issue edited by triager",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
        },
    )
    session = gw.client("session")
    assert session.call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [704],
            "holder": {"branch": "fix/before-close", "machine": "laptop"},
        },
    )["success"]
    with gw.raw_github._write(gw.repo) as data:
        issue = data["issues"][0]
        issue["lastClosedAt"] = "2030-01-01T10:30:00Z"
        issue["labels"] = ["priority:1"]
        data["issueEvents"] = [
            {
                "at": "2030-01-01T11:05:00Z",
                "kind": "labeled",
                "target": "issue#704",
                "by": "triager",
                "label": "priority:1",
            }
        ]
        data["now"] = "2030-01-01T11:10:00Z"

    audit = gw.client("owner").call("gateway-audit", {"repo": gw.repo})
    assert audit["success"]
    assert audit["data"]["outside"] == []


# ── pr-dequeue: the foreman takes a pull request out of the queue (#4047) ──


def test_the_foreman_may_dequeue_but_never_merge():
    """#4047: the owner gave the foreman a way to stop a merge, never to make one."""
    assert "pr-dequeue" in ROUTES["foreman"] and "pr-dequeue" in ROUTES["owner"]
    assert "pr-merge" not in ROUTES["foreman"]
    assert "pr-dequeue" in ROUTES["lane"]  # The PR a queue final's attribution names (#4362).
    for route in ("cell", "session", "heartbeat"):
        assert "pr-dequeue" not in ROUTES[route]


def test_the_foreman_takes_a_queued_pull_request_out_and_the_audit_names_it(run, tmp_path):
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).data["state"] == (
        "queued"
    )
    assert gateway("foreman", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).error.code == (
        "COMMAND_NOT_FOUND"
    )
    dequeued = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head=PR44_HEAD)
    assert dequeued.data == {
        "state": "open",
        "autoMerge": False,
        "changed": True,
        "dequeued": True,
        "mergeQueue": {"required": True, "queued": False},
    }
    assert dequeued.reasoning == "Pull request 44: took it out of the merge queue"
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeQueue"] == {"required": True} and pull["autoMerge"] is False
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.command == "pr-dequeue"
    assert entry.input == {"repo": REPO, "number": 44, "head": PR44_HEAD}
    assert entry.result == {"success": True, "data": {"dequeued": True}}
    rows = gateway("foreman", "gateway-audit", repo=REPO, pr=44).data["entries"]
    assert [row["command"] for row in rows] == ["verification-record", "pr-merge", "pr-dequeue"]
    assert rows[-1]["actor"]["id"].startswith("foreman") and rows[-1]["target"] == "pr#44"
    again = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head=PR44_HEAD)
    assert (again.data["changed"], again.data["dequeued"]) == (False, False)
    assert again.reasoning == "Pull request 44 was not set to merge"


def test_the_foreman_turns_off_auto_merge_waiting_to_enter_the_queue(run):
    gateway = behind_a_queue(run, 47, PR47_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=47, head=PR47_HEAD).data["autoMerge"]
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=47, head=PR47_HEAD)
    assert result.data == {
        "state": "open",
        "autoMerge": False,
        "changed": True,
        "dequeued": False,
        "mergeQueue": {"required": True, "queued": False},
    }
    assert result.reasoning == "Pull request 47: turned auto-merge off"


@pytest.mark.parametrize(
    "queue,number,head,set_up",
    [
        (True, 44, PR44_HEAD, True),  # In the queue.
        (True, 47, PR47_HEAD, True),  # Auto-merge set, waiting to enter.
        (True, 44, PR44_HEAD, False),  # Validated and green: pr-merge would queue it.
        (False, 44, PR44_HEAD, False),  # Validated and green: pr-merge would merge it.
        (False, 41, "1" * 40, False),  # Already merged.
    ],
)
def test_pr_dequeue_never_merges_or_queues(run, monkeypatch, queue, number, head, set_up):
    """Whatever it finds, pr-dequeue's only GitHub writes turn auto-merge off and dequeue."""
    gateway = behind_a_queue(run, number, head) if queue else run()
    if not queue and number != 41:
        assert gateway(
            "lane", "verification-record", repo=REPO, head=head, result="passed", summary="ok"
        ).success
    if set_up:
        assert gateway("lane", "pr-merge", repo=REPO, number=number, head=head).success
    before = next(p for p in gateway.github()["pullRequests"] if p["number"] == number)

    def forbidden(self, *args, **kwargs):
        raise AssertionError("pr-dequeue reached a write that merges or queues")

    # add_comment and set_labels are pr-merge's post-merge claim cleanup (_release_on_merge).
    for method in ("merge_pull", "enable_auto_merge", "enqueue_pull", "add_comment", "set_labels"):
        monkeypatch.setattr(FakeGitHub, method, forbidden)
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=number, head=head)
    assert result.success, result.error
    after = next(p for p in gateway.github()["pullRequests"] if p["number"] == number)
    assert after["state"] == before["state"]
    assert after.get("autoMerge") in (False, None)
    assert not (after.get("mergeQueue") or {}).get("queued")
    assert result.data["state"] == ("merged" if number == 41 else "open")


def test_pr_dequeue_is_bound_to_the_head_it_was_given(run, tmp_path):
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head="9" * 40)
    assert result.error.code == "HEAD_MOVED" and result.error.details["head"] == PR44_HEAD
    assert "pr-status" in result.error.suggestion and "pr-dequeue" in result.error.suggestion
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeQueue"]["queued"] is True  # Still queued: nothing was written.
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.command == "pr-dequeue"
    assert entry.result == {"success": False, "error": {"code": "HEAD_MOVED"}}


@pytest.mark.parametrize("number,state", [(41, "merged"), (42, "closed"), (44, "open")])
def test_a_stale_head_is_refused_whatever_the_state(run, number, state):
    gateway = run()
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == number)
    assert gateway("owner", "pr-status", repo=REPO, number=number).data["state"] == state
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=number, head="9" * 40)
    assert result.error.code == "HEAD_MOVED" and result.error.details["head"] == pull["head"]


def test_a_head_that_moves_between_writes_stops_the_second(run, monkeypatch, tmp_path):
    """The dequeue took, but GitHub queued the pull request again at a head the foreman never
    read: the second pass is refused before it writes, and the journal keeps that the first
    pass dequeued."""
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    calls = []

    def requeued(self, repo, number):
        calls.append(number)
        with self._write(repo) as data:
            pull = self._pull(data, number)
            pull.update(head="f" * 40)
            self._enqueue(pull, "f" * 40)

    monkeypatch.setattr(FakeGitHub, "dequeue_pull", requeued)
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head=PR44_HEAD)
    assert result.error.code == "HEAD_MOVED" and result.error.details["head"] == "f" * 40
    assert result.error.details["changed"] is True and result.error.details["dequeued"] is True
    assert calls == [44]  # Once: the second dequeue would act on the new head.
    entry = read_journal(tmp_path / "run" / "state" / "journal")[-1]
    assert entry.command == "pr-dequeue"
    assert entry.result == {"success": False, "error": {"code": "HEAD_MOVED", "dequeued": True}}


def test_pr_dequeue_on_a_closed_or_merged_pull_request_writes_nothing(run):
    gateway = run()
    closed = gateway("foreman", "pr-dequeue", repo=REPO, number=42, head="2" * 40)
    assert closed.error.code == "PR_CLOSED"
    merged = gateway("foreman", "pr-dequeue", repo=REPO, number=41, head="1" * 40)
    assert merged.data == {
        "state": "merged",
        "autoMerge": False,
        "changed": False,
        "dequeued": False,
    }
    missing = gateway("foreman", "pr-dequeue", repo=REPO, number=4999, head="1" * 40)
    assert missing.error.code == "NOT_FOUND"


def test_a_dequeue_that_does_not_take_says_to_call_pr_dequeue_again(run, monkeypatch):
    monkeypatch.setattr(FakeGitHub, "dequeue_pull", lambda self, repo, number: None)
    gateway = behind_a_queue(run, 44, PR44_HEAD)
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head=PR44_HEAD)
    assert result.error.code == "STILL_QUEUED"
    assert "pr-dequeue again" in result.error.suggestion
    assert "pr-merge" not in result.error.suggestion


def test_pr_dequeue_spends_the_foreman_s_write_budget(run):
    gateway = behind_a_queue(run, 44, PR44_HEAD, writesPerHour={"foreman": 0})
    assert gateway("lane", "pr-merge", repo=REPO, number=44, head=PR44_HEAD).success
    result = gateway("foreman", "pr-dequeue", repo=REPO, number=44, head=PR44_HEAD)
    assert result.error.code == "WRITE_BUDGET_EXCEEDED"
    pull = next(p for p in gateway.github()["pullRequests"] if p["number"] == 44)
    assert pull["mergeQueue"]["queued"] is True


# ── The owner's acceptance of an outside issue (#4149) ─────────────────────

ACCEPTED = "intake:accepted"
#: The fixture's labels, with the acceptance label the repository would define.
LABELS = [*fixture()["labels"], ACCEPTED]


def _gateway(run_dir: Path, route: str):
    from botcore_factory.gateway.service import Gateway

    config = GatewayConfig.model_validate_json((run_dir / "config.json").read_text("utf-8"))
    github = FakeGitHub(run_dir / "github.json", bot=config.bot)
    return Gateway(github, config, GatewayState(run_dir / "state"), route)


def test_the_gateway_refuses_intake_accepted_on_the_foreman_lane_cell_and_session_routes(
    run, tmp_path
):
    from botcore_factory.gateway.service import Refusal

    gateway = run(labels=LABELS)
    # The foreman serves issue-label and is refused the label; the others do not serve it.
    refused = gateway("foreman", "issue-label", repo=REPO, number=103, add=[ACCEPTED])
    assert refused.error.code == "FORBIDDEN"
    assert "owner" in refused.error.suggestion and "needs:decision" in refused.error.suggestion
    for route in ("lane", "cell", "session"):
        assert "issue-label" not in ROUTES[route], route
        result = gateway(route, "issue-label", repo=REPO, number=103, add=[ACCEPTED])
        assert result.error.code == "COMMAND_NOT_FOUND", route
    # Were any of them given issue-label, the rule inside the gateway still refuses it.
    for route in ("foreman", "lane", "cell", "session"):
        with pytest.raises(Refusal) as caught:
            _gateway(tmp_path / "run", route).issue_label(REPO, 103, [ACCEPTED], [])
        assert caught.value.result.error.code == "FORBIDDEN", route
    assert (
        ACCEPTED not in next(i for i in gateway.github()["issues"] if i["number"] == 103)["labels"]
    )


def test_the_gateway_applies_intake_accepted_on_the_owner_route(run):
    gateway = run(labels=LABELS)
    applied = gateway("owner", "issue-label", repo=REPO, number=103, add=[ACCEPTED])
    assert applied.success, applied.error
    assert ACCEPTED in applied.data["labels"]
    # Any route that labels may take it off again: that only holds the issue back.
    removed = gateway("foreman", "issue-label", repo=REPO, number=103, remove=[ACCEPTED])
    assert removed.success, removed.error
    assert ACCEPTED not in removed.data["labels"]


def test_issue_create_refuses_intake_accepted_on_every_route_but_the_owner_s(run):
    gateway = run(labels=LABELS)
    filing = {"repo": REPO, "title": "Accepted at birth", "body": "Text.", "labels": [ACCEPTED]}
    for route in ("foreman", "lane", "cell"):
        keyed = {**filing, "dedupe_key": f"accepted-{route}", "parent": 101}
        result = gateway(route, "issue-create", **keyed)
        assert result.error.code == "FORBIDDEN", (route, result.error)
    assert "issue-create" not in ROUTES["session"]
    created = gateway("owner", "issue-create", **filing, dedupe_key="accepted-owner")
    assert created.success, created.error


def test_issue_label_writes_only_its_change_so_an_acceptance_removed_meanwhile_stays_removed(
    run, tmp_path
):
    """#4149: the foreman read the issue while it had intake:accepted and the owner took the
    label off on GitHub before the foreman's write; the write must not put it back."""
    from botcore_factory.gateway.service import Gateway

    gateway = run(labels=LABELS)
    run_dir = tmp_path / "run"
    config = GatewayConfig.model_validate_json((run_dir / "config.json").read_text("utf-8"))
    github = FakeGitHub(run_dir / "github.json", bot=config.bot)
    before = github.issue(REPO, 103)
    assert before is not None and ACCEPTED not in before["labels"]
    stale = {**before, "labels": [*before["labels"], ACCEPTED]}
    github.issue = lambda repo, number: dict(stale)  # type: ignore[method-assign]
    Gateway(github, config, GatewayState(run_dir / "state"), "foreman").issue_label(
        REPO, 103, ["needs:decision"], []
    )
    after = next(i for i in gateway.github()["issues"] if i["number"] == 103)["labels"]
    assert "needs:decision" in after and ACCEPTED not in after


def test_issue_get_dates_intake_accepted_and_leaves_an_undated_one_undated(run, tmp_path):
    gateway = run(labels=LABELS)
    assert "accepted" not in gateway("foreman", "issue-get", repo=REPO, number=103).data
    gateway("owner", "issue-label", repo=REPO, number=103, add=[ACCEPTED])
    got = gateway("foreman", "issue-get", repo=REPO, number=103).data
    assert got["accepted"] == {"at": None, "editedAt": None}  # The fake world dates nothing.


# ── #4343: the author rule in issue-claim's preflight ─────────────────────

TRUSTED_PATH = "scripts/policy/trusted-authors.json"
TRUSTED = json.dumps(
    {"schemaVersion": 1, "issues": [{"kind": "user", "login": "example-owner", "id": 501}]}
)


def _trusting(run, **github):
    """A gateway whose configuration names the trusted-author list, read from main."""
    files = github.pop("files", {TRUSTED_PATH: TRUSTED})
    return run(labels=LABELS, trustedAuthors={REPO: TRUSTED_PATH}, files=files, **github)


@pytest.mark.parametrize(
    ("author", "said"),
    [
        ({"login": "example-owner", "association": "OWNER"}, "whose id or type cannot be read"),
        (
            {"login": "example-owner", "type": "User", "id": 999, "association": "OWNER"},
            "from outside account user example-owner",
        ),
    ],
)
def test_issue_claim_refuses_a_listed_login_without_its_account_id(run, author, said):
    """#4168: a listed login is not enough: an author with no id, or with another account's id
    (a login taken after a rename), is refused as outside work at the claim."""
    gateway = _trusting(run)

    def change(data):
        next(i for i in data["issues"] if i["number"] == 101)["author"] = author

    gateway.edit(change)
    refused = gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert refused.error.code == "NOT_DISPATCHABLE", refused.error
    assert said in refused.error.message


def _accept(gateway, number: int, at: str | None, edited: str | None = None) -> None:
    def change(data):
        issue = next(i for i in data["issues"] if i["number"] == number)
        issue["labels"].append(ACCEPTED)
        issue["acceptedAt"], issue["editedAt"] = at, edited

    gateway.edit(change)


# The cell route does not serve issue-claim: a cell claims at cell-register, which holds it.
@pytest.mark.parametrize("route", ["session", "foreman", "lane", "owner"])
def test_issue_claim_refuses_an_outside_issue_the_owner_has_not_accepted(run, route):
    gateway = _trusting(run)
    holder = {**HOLDER, "branch": f"t3/{route}-outside"}
    before = gateway.github()
    refused = gateway(route, "issue-claim", repo=REPO, numbers=[103], holder=holder)
    assert refused.error.code == "NOT_DISPATCHABLE", refused.error
    assert "example-stranger" in refused.error.message and ACCEPTED in refused.error.message
    assert "owner" in refused.error.suggestion
    # Refused before any write: no claim comment, no status label.
    after = gateway.github()
    assert after["issues"] == before["issues"]
    # All or none: a trusted issue claimed with it is not claimed either.
    both = gateway(route, "issue-claim", repo=REPO, numbers=[101, 103], holder=holder)
    assert both.error.code == "NOT_DISPATCHABLE"
    assert gateway.github()["issues"] == before["issues"]


def test_issue_claim_takes_an_outside_issue_once_accepted_and_not_edited_since(run):
    gateway = _trusting(run)
    _accept(gateway, 103, at="2030-01-02T00:00:00Z", edited="2030-01-01T00:00:00Z")
    claimed = gateway("session", "issue-claim", repo=REPO, numbers=[103], holder=HOLDER)
    assert claimed.success, claimed.error
    issue = next(i for i in gateway.github()["issues"] if i["number"] == 103)
    assert "status:in-progress" in issue["labels"]


@pytest.mark.parametrize(
    ("at", "edited"),
    [(None, None), ("2030-01-02T00:00:00Z", "2030-01-03T00:00:00Z")],
    ids=["undated", "edited-after"],
)
def test_issue_claim_refuses_an_acceptance_undated_or_older_than_the_last_edit(run, at, edited):
    gateway = _trusting(run)
    _accept(gateway, 103, at=at, edited=edited)
    refused = gateway("session", "issue-claim", repo=REPO, numbers=[103], holder=HOLDER)
    assert refused.error.code == "NOT_DISPATCHABLE", refused.error
    assert "edited after" in refused.error.message


def test_issue_claim_takes_a_trusted_author_s_issue(run):
    gateway = _trusting(run)
    assert gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER).success


@pytest.mark.parametrize(
    "files",
    # Missing, misshapen, and content GitHub gives that is not text (the fake's stand-in).
    [{}, {TRUSTED_PATH: "{not json"}, {TRUSTED_PATH: 1}],
    ids=["missing", "misshapen", "not-text"],
)
def test_issue_claim_trusts_no_one_when_the_list_is_missing_or_unusable(run, files):
    gateway = _trusting(run, files=files)
    refused = gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert refused.error.code == "NOT_DISPATCHABLE", refused.error
    assert refused.error.details["trustedAuthors"]["problem"]
    # As the lane does with such a list, an issue the owner has accepted still goes ahead.
    _accept(gateway, 101, at="2030-01-02T00:00:00Z")
    accepted = gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert accepted.success, accepted.error


def test_issue_claim_s_refusal_spends_no_write(run):
    gateway = _trusting(run, writesPerHour={"session": 1})
    refused = gateway("session", "issue-claim", repo=REPO, numbers=[103], holder=HOLDER)
    assert refused.error.code == "NOT_DISPATCHABLE"
    claimed = gateway("session", "issue-claim", repo=REPO, numbers=[101], holder=HOLDER)
    assert claimed.success, claimed.error


@pytest.mark.parametrize("status", ["status:planned", "status:in-progress"])
def test_issue_label_refuses_to_plan_or_start_an_outside_issue_the_owner_has_not_accepted(
    run, status
):
    gateway = _trusting(run)
    before = gateway.github()["issues"]
    for route in ("foreman", "owner"):
        refused = gateway(route, "issue-label", repo=REPO, number=103, add=[status])
        assert refused.error.code == "NOT_DISPATCHABLE", (route, refused.error)
        assert "nothing was labelled" in refused.error.message
    assert gateway.github()["issues"] == before
    # Other labels, a trusted author's issue, and the owner accepting it in the same call pass.
    assert gateway("foreman", "issue-label", repo=REPO, number=103, add=["area:core"]).success
    assert gateway("foreman", "issue-label", repo=REPO, number=101, add=[status]).success
    both = gateway("owner", "issue-label", repo=REPO, number=103, add=[ACCEPTED, status])
    assert both.success, both.error


def test_issue_label_plans_an_outside_issue_once_accepted_and_judges_the_labels_it_leaves(run):
    gateway = _trusting(run)
    _accept(gateway, 103, at="2030-01-02T00:00:00Z")
    planned = gateway("foreman", "issue-label", repo=REPO, number=103, add=["status:planned"])
    assert planned.success, planned.error
    # Taking the acceptance off in the same call leaves it unaccepted: refused.
    dropped = gateway(
        "foreman",
        "issue-label",
        repo=REPO,
        number=103,
        add=["status:in-progress"],
        remove=[ACCEPTED],
    )
    assert dropped.error.code == "NOT_DISPATCHABLE", dropped.error


def test_issue_claim_has_no_author_rule_for_a_repository_the_configuration_names_no_list(run):
    gateway = run(labels=LABELS)
    assert gateway("session", "issue-claim", repo=REPO, numbers=[103], holder=HOLDER).success


def test_trusted_authors_must_name_a_served_repository_and_a_path_inside_it():
    base = {
        k: v for k, v in fixture().items() if k in {"bot", "owner", "repositories", "ownerEmails"}
    }
    with pytest.raises(ValueError, match="does not serve"):
        GatewayConfig.model_validate({**base, "trustedAuthors": {"other/repo": TRUSTED_PATH}})
    for path in ("/etc/passwd", "../x.json", "a//b.json", ""):
        with pytest.raises(ValueError, match="relative path"):
            GatewayConfig.model_validate({**base, "trustedAuthors": {REPO: path}})


def test_issue_label_judges_an_acceptance_already_there_as_it_stands(run):
    """Adding intake:accepted again writes no new event, so a triager's undated label stays
    undated: the owner's call that also plans the issue is refused."""
    gateway = _trusting(run)
    _accept(gateway, 103, at=None)
    refused = gateway(
        "owner", "issue-label", repo=REPO, number=103, add=[ACCEPTED, "status:planned"]
    )
    assert refused.error.code == "NOT_DISPATCHABLE", refused.error


def test_issue_get_refuses_a_read_that_names_another_issue(run, monkeypatch):
    """GitHub answering for another issue would lend this one its labels and acceptance (#4343)."""
    gateway = run()
    from botcore_factory.gateway.github import FakeGitHub

    read = FakeGitHub.issue
    monkeypatch.setattr(
        FakeGitHub,
        "issue",
        lambda self, repo, n: (
            {**read(self, repo, n), "number": n + 1} if read(self, repo, n) else None
        ),
    )
    result = gateway("lane", "issue-get", repo=REPO, number=101)
    assert not result.success and result.error.code == "GITHUB_UNAVAILABLE"
    assert "names another" in result.error.message
    # A number that only compares equal (True == 1, 101.0 == 101) names no issue either.
    for odd in (101.0, "101"):
        monkeypatch.setattr(
            FakeGitHub,
            "issue",
            lambda self, repo, n, odd=odd: {**read(self, repo, n), "number": odd},
        )
        assert (
            gateway("lane", "issue-get", repo=REPO, number=101).error.code == "GITHUB_UNAVAILABLE"
        )
    # True == 1: a read of #1 answered with ``true`` is refused too, not passed on as #1.
    monkeypatch.setattr(
        FakeGitHub, "issue", lambda self, repo, n: {**read(self, repo, 101), "number": True}
    )
    assert gateway("lane", "issue-get", repo=REPO, number=1).error.code == "GITHUB_UNAVAILABLE"


# ── The owner's hold on an issue (#4773) ───────────────────────────────────

PARKED = "status:parked"


def test_only_the_owner_route_parks_or_unparks_an_issue(run):
    gateway = run(labels=[*LABELS, PARKED])
    refused = gateway("foreman", "issue-label", repo=REPO, number=103, add=[PARKED])
    assert refused.error.code == "FORBIDDEN"
    assert "owner" in refused.error.suggestion
    filing = {"repo": REPO, "title": "Parked at birth", "body": "Text.", "labels": [PARKED]}
    born = gateway("foreman", "issue-create", **filing, dedupe_key="parked-foreman", parent=101)
    assert born.error.code == "FORBIDDEN"
    parked = gateway("owner", "issue-label", repo=REPO, number=103, add=[PARKED])
    assert parked.success, parked.error
    assert PARKED in parked.data["labels"]
    # A write that leaves the label as it found it passes; taking it off is the owner's.
    kept = gateway("foreman", "issue-label", repo=REPO, number=103, add=[PARKED])
    assert kept.success, kept.error
    assert not kept.data["changed"]
    refused = gateway("foreman", "issue-label", repo=REPO, number=103, remove=[PARKED])
    assert refused.error.code == "FORBIDDEN"
    unparked = gateway("owner", "issue-label", repo=REPO, number=103, remove=[PARKED])
    assert unparked.success, unparked.error
    assert PARKED not in unparked.data["labels"]


def test_a_parked_issue_is_never_claimed_and_a_release_keeps_the_owner_s_hold(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path / "parked",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", PARKED, "status:in-progress", "execution:bounded"],
            "issues": [
                {
                    "number": 701,
                    "title": "Planned issue",
                    "state": "open",
                    "labels": ["status:planned", "execution:bounded"],
                },
                {
                    "number": 702,
                    "title": "Parked issue",
                    "state": "open",
                    "labels": [PARKED, "execution:bounded"],
                },
            ],
        },
    )
    session = gw.client("session")
    holder = {"branch": "fix/wip", "machine": "laptop"}

    def labels(number):
        return gw.raw_github.issue(gw.repo, number)["labels"]

    claim = {"repo": gw.repo, "numbers": [701, 702], "holder": holder}
    refused = session.call("issue-claim", claim)
    assert not refused["success"] and refused["error"]["code"] == "NOT_DISPATCHABLE"
    assert PARKED in refused["error"]["message"]
    assert labels(701) == ["status:planned", "execution:bounded"]
    assert labels(702) == [PARKED, "execution:bounded"]

    assert session.call("issue-claim", {**claim, "numbers": [701]})["success"]
    # The owner parks the issue while it is claimed: no renewal, and the release keeps the hold.
    with gw.raw_github._write(gw.repo) as data:
        data["issues"][0]["labels"].append(PARKED)
    renewal = session.call("issue-claim", {**claim, "numbers": [701]})
    assert not renewal["success"] and renewal["error"]["code"] == "NOT_DISPATCHABLE"
    released = session.call(
        "issue-release", {"repo": gw.repo, "number": 701, "holder": holder, "reason": "parked"}
    )
    assert released["success"] and released["data"]["record"]["label"] == PARKED
    assert sorted(labels(701)) == ["execution:bounded", PARKED]
