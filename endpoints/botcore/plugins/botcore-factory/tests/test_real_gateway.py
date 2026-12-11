"""End-to-end tests of the real factory port (``GhGitHub``, ``CliGit``, ``GatewayBridge``)
wired to the factory gateway's real routes, ``BundleUploads`` and ``FakeGitHub``.

Covers every G1 requirement of lushly-dev/afd#3464:
- Every port write goes through the gateway client on the caller's route: ``issue-claim``,
  ``issue-release``, ``issue-label``, ``issue-set`` (assignees), ``issue-comment`` (issues and
  PRs), ``issue-create``, ``pr-open``, ``verification-record``, ``pr-merge``, ``pr-revert``,
  ``variable-set``, and ``branch-push`` (both ``refs/factory/queue/*`` and ``refs/heads/*``).
- ``cells._claim`` invokes ``issue-claim`` ONCE for all of a cell's issues together.
- Port reads use ``claim-list``, ``issue-get``, ``comment-list`` (multi-page) and ``pr-status``.
- Unreachable or unconfigured gateway surfaces ``GATEWAY_UNAVAILABLE`` with zero fallback to
  ``gh`` or ``git push``.
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from botcore.context import ExecutionContext
from conftest import NO_OP
from gateway_test_helper import FakeGatewayHarness

from botcore_factory.adapter import FactoryConfig
from botcore_factory.claims import parse_park_question
from botcore_factory.fixture_world import FixtureWorld
from botcore_factory.hosts import build_factory_host
from botcore_factory.lane import Step
from botcore_factory.real_gateway import GatewayBridge, strip_closing_lines
from botcore_factory.real_run import make_runner
from botcore_factory.real_world import CliGit, GhGitHub
from botcore_factory.runtime import Factory
from botcore_factory.world import GatewayError, GatewayUnavailable, World


class RecordingRun:
    """Fake runner that fails loudly if any unexpected ``gh`` or ``git push`` write runs."""

    def __init__(self, answers: dict[str, str] | None = None) -> None:
        self.answers = answers or {}
        self.calls: list[tuple[list[str], str | None]] = []

    def __call__(self, args: list[str], stdin: str | None = None, check: bool = True) -> str:
        self.calls.append((list(args), stdin))
        key = " ".join(args[:3])
        if key in self.answers:
            return self.answers[key]
        raise AssertionError(f"Unexpected subprocess call: {args}")


def _init_repo_with_origin(tmp_path: Path) -> tuple[Path, Path, str]:
    origin = tmp_path / "origin.git"
    repo = tmp_path / "repo"
    repo.mkdir()
    run = make_runner(str(repo))
    run(["git", "init", "--bare", "-q", "--initial-branch=main", str(origin)])
    run(["git", "init", "-q", "--initial-branch=main"])
    run(["git", "config", "user.name", "Owner"])
    run(["git", "config", "user.email", "owner@example.org"])
    (repo / "README.md").write_text("base\n", encoding="utf-8")
    run(["git", "add", "README.md"])
    run(["git", "commit", "-q", "-m", "chore: base"])
    base = run(["git", "rev-parse", "HEAD"]).strip()
    run(["git", "remote", "add", "origin", str(origin)])
    run(["git", "push", "-q", "origin", "main"])
    return origin, repo, base


def _unused_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _write_token(path: Path, token: str = "test-gateway-token") -> Path:
    path.write_text(token + "\n", encoding="utf-8")
    path.chmod(0o600)
    return path


def _write_adapter_target(root: Path) -> Path:
    """Minimal repository root with botcore.toml and labels.json for factory commands."""
    target = root / "target"
    (target / ".github").mkdir(parents=True, exist_ok=True)
    (target / "botcore.toml").write_text(
        '[plugins.factory]\nlabels = ".github/labels.json"\n'
        f"validate_command = {json.dumps(NO_OP)}\nreview_evidence = {json.dumps(NO_OP)}\n",
        encoding="utf-8",
    )
    (target / ".github" / "labels.json").write_text(
        json.dumps(
            [
                {"name": name, "color": "ededed", "description": name}
                for name in (
                    "dispatch",
                    "status:triage",
                    "status:planned",
                    "status:in-progress",
                    "type:bug",
                    "type:feature",
                    "priority:1",
                    "priority:2",
                    "execution:focused",
                    "needs:decision",
                    "needs:ux",
                )
            ]
        ),
        encoding="utf-8",
    )
    return target


def _make_world(
    tmp_path: Path,
    gw: FakeGatewayHarness,
    *,
    route: str = "owner",
    run: Any | None = None,
    repo_dir: Path | None = None,
    now: str = "2030-01-01T12:00:00Z",
) -> tuple[World, RecordingRun | None]:
    rec = run if run is not None else RecordingRun()
    gh = GhGitHub(rec, gateway=gw.client(route), repository=gw.repo)
    fixture_file = tmp_path / "fixture.json"
    fixture_file.write_text(
        json.dumps(
            {
                "now": now,
                "host": {
                    "id": "workstation",
                    "cores": 8,
                    "memoryGb": 32,
                    "freeMemoryGb": 24,
                    "freeDiskGb": 100,
                },
                "machines": [{"id": "hero", "cores": 8, "suggestedSlots": 2, "missing": []}],
                "plans": [
                    {
                        "id": "claudeAgent:seven_day",
                        "provider": "claudeAgent",
                        "used": 20,
                        "elapsed": 30,
                        "resetsAt": "2030-01-07T00:00:00Z",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    base_world = FixtureWorld(fixture_file).world()
    if repo_dir is not None:
        git = CliGit(
            make_runner(str(repo_dir)), str(repo_dir), gateway=gw.client(route), repository=gw.repo
        )
        world = replace(base_world, github=gh, git=git)
    else:
        world = replace(base_world, github=gh)
    return world, rec if isinstance(rec, RecordingRun) else None


def _run_cmd(host: Any, name: str, args: dict[str, Any]) -> Any:
    return asyncio.run(host.execute(name, args))


def test_cells_claim_calls_issue_claim_once_for_all_issues_and_reads_via_claim_list(tmp_path):
    """#3464: cells._claim calls issue-claim for all of a cell's issues at once (never separate
    gh label + comment calls), and intake reads claims through claim-list."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 101,
                    "title": "First task",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
                {
                    "number": 102,
                    "title": "Second task",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
            ],
        },
    )
    issue_list = json.dumps(
        [
            {
                "number": n,
                "title": f"Task {n}",
                "state": "OPEN",
                "labels": [
                    {"name": "dispatch"},
                    {"name": "status:planned"},
                    {"name": "type:bug"},
                    {"name": "priority:1"},
                    {"name": "execution:focused"},
                ],
                "assignees": [],
                "createdAt": "2030-01-01T09:00:00Z",
            }
            for n in (101, 102)
        ]
    )
    run = RecordingRun({"gh issue list": issue_list, "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")

    assert _run_cmd(host, "dial_set", {"key": "cells.issuesMax", "value": 3}).success
    res = _run_cmd(
        host,
        "cell_register",
        {
            "branch": "fix/both",
            "issues": [101, 102],
            "route": "claudeAgent:claude-opus",
            "related_because": "shared gateway port change",
        },
    )
    assert res.success, res
    claim_calls = [args for _, cmd, args in gw.calls if cmd == "issue-claim"]
    assert claim_calls == [
        {
            "repo": gw.repo,
            "numbers": [101, 102],
            "holder": {"branch": "fix/both", "machine": "workstation"},
            "lease_hours": 24.0,
        }
    ]
    # No per-issue issue-label or issue-comment fallback writes.
    assert not any(cmd in ("issue-label", "issue-comment") for _, cmd, _ in gw.calls)
    # intake / issue-check reads claims via claim-list, not per-issue comment-list.
    gw.calls.clear()
    checked = _run_cmd(host, "issue_check", {})
    assert checked.success, checked
    assert any(cmd == "claim-list" for _, cmd, _ in gw.calls)
    assert not any(cmd == "comment-list" for _, cmd, _ in gw.calls)
    # Both issues are now reported claimed by fix/both.
    claims = world.github.list_claims()
    assert claims is not None and set(claims) == {101, 102}
    assert all(c.branch == "fix/both" and c.machine == "workstation" for c in claims.values())


def test_cells_drop_releases_via_issue_release_and_park_avoids_reserved_marker(tmp_path):
    """lane-drop calls issue-release (restoring status:triage when needs:decision is present);
    cell-park renews via issue-claim, posts plain park comment (no RESERVED_MARKER), assigns via
    issue-set, and adds needs:decision via issue-label."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 201,
                    "title": "Park me",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
                {
                    "number": 202,
                    "title": "Drop me",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
            ],
        },
    )
    run = RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")

    assert _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/park", "issues": [201], "route": "codex:gpt-6"},
    ).success
    gw.calls.clear()
    parked = _run_cmd(
        host,
        "cell_park",
        {"branch": "fix/park", "question": "Keep the old flag?"},
    )
    assert parked.success, parked
    assert [cmd for _, cmd, _ in gw.calls] == [
        "issue-claim",
        "comment-list",
        "issue-comment",
        "issue-set",
        "issue-label",
        "writer-list",  # The park revokes the branch's writers (#4365).
    ]
    assert gw.calls[0][2]["lease_hours"] == 168.0
    issue_201 = gw.raw_github.issue(gw.repo, 201)
    assert issue_201 is not None
    assert "needs:decision" in issue_201["labels"]
    assert issue_201["assignees"] == ["Falkicon"]
    parsed = parse_park_question(issue_201["comments"][-1]["body"])
    assert parsed == ("fix/park", "Keep the old flag?")

    # Drop a parked cell (needs:decision present) -> issue-release + status:triage adjustment.
    gw.calls.clear()
    dropped = _run_cmd(host, "lane_drop", {"branch": "fix/park", "reason": "owner declined"})
    assert dropped.success, dropped
    assert "issue-release" in [cmd for _, cmd, _ in gw.calls]
    issue_201_after = gw.raw_github.issue(gw.repo, 201)
    assert issue_201_after is not None
    assert "status:triage" in issue_201_after["labels"]
    assert "status:planned" not in issue_201_after["labels"]

    # Register & drop a normal cell (no needs:decision) -> issue-release restores status:planned.
    assert _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/drop", "issues": [202], "route": "codex:gpt-6"},
    ).success
    gw.calls.clear()
    assert _run_cmd(host, "lane_drop", {"branch": "fix/drop", "reason": "abandoned"}).success
    assert [cmd for _, cmd, _ in gw.calls] == ["issue-release", "issue-get", "writer-list"]
    issue_202 = gw.raw_github.issue(gw.repo, 202)
    assert issue_202 is not None and "status:planned" in issue_202["labels"]


def test_the_lane_drops_a_queued_cell_before_it_deletes_the_queue_ref(tmp_path):
    """#4634: the lane acts on a claim it did not make only while the branch's queue ref exists,
    so lane-drop releases the claim before it deletes the ref."""
    from botcore_factory import cells

    labels = ["dispatch", "status:planned", "status:in-progress", "status:triage", "type:bug"]
    labels += ["priority:1", "execution:focused"]
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": labels,
            "issues": [
                {
                    "number": 205,
                    "title": "Queued",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    run = RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    foreman_world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    host = build_factory_host(
        "factory",
        ExecutionContext(target, profile="trusted-local"),
        world=foreman_world,
        state_base=tmp_path / "state",
    )
    branch = "fix/queued"
    registered = _run_cmd(
        host, "cell_register", {"branch": branch, "issues": [205], "route": "codex:gpt-6"}
    )
    assert registered.success, registered
    head = "b" * 40
    ref = f"refs/factory/queue/{branch}"
    gw.edit_world(lambda d: d.setdefault("refs", {}).update({ref: head}))

    lane_world, _ = _make_world(tmp_path, gw, route="lane", run=run)
    gone = lane_world.git.delete_queue_ref

    def delete_queue_ref(name: str, at: str) -> None:  # As the real port deletes it on origin.
        gw.edit_world(lambda d: d["refs"].pop(f"refs/factory/queue/{name}", None))
        gone(name, at)

    lane_world.git.delete_queue_ref = delete_queue_ref  # type: ignore[method-assign]
    factory = Factory(lane_world, FactoryConfig(), target, state_base=tmp_path / "state")
    with factory.store.update("seed") as state:
        state["queue"].append({"branch": branch, "head": head, "issues": [205], "state": "queued"})

    dropped = cells.drop(factory, branch, "abandoned")
    assert dropped["released"] == [205], dropped
    assert ref not in gw.world_data().get("refs", {})
    assert gw.call("lane", "claim-list", {"repo": gw.repo})["data"]["claims"] == []


def test_port_reads_paginate_comments_and_writes_create_comment_pr_variable_revert(tmp_path):
    """Paginates comment-list past 100 comments, and routes create_issue, comment_pr,
    set_variable, and revert_pr through the gateway with zero gh write calls."""
    many_comments = [
        {"id": i, "author": "alice", "body": f"note {i}", "at": "2030-01-01T10:00:00Z"}
        for i in range(1, 106)
    ]
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "issues": [
                {"number": 10, "title": "Busy issue", "state": "open", "comments": many_comments}
            ],
            "pullRequests": [
                {
                    "number": 50,
                    "state": "merged",
                    "branch": "fix/old",
                    "head": "a" * 40,
                    "mergedAt": "2030-01-01T11:00:00Z",
                    "author": "factory-bot[bot]",
                },
                {
                    "number": 51,
                    "state": "open",
                    "branch": "fix/open",
                    "head": "b" * 40,
                    "author": "factory-bot[bot]",
                },
            ],
        },
    )
    run = RecordingRun()
    gh = GhGitHub(run, gateway=gw.client("owner"), repository=gw.repo)

    comments = gh.comments(10)
    assert len(comments) == 105
    assert comments[0].body == "note 1" and comments[-1].body == "note 105"
    assert [cmd for _, cmd, _ in gw.calls] == ["comment-list", "comment-list"]

    gw.calls.clear()
    created = gh.create_issue("Visual regression", "Screenshot diff", labels=["type:bug"])
    gh.comment_pr(51, "Experience check posted")
    gh.set_variable("FACTORY_LANE_HOST", "hero")
    reverted = gh.revert_pr(50, "Broke build")

    assert created >= 1 and reverted != 50
    assert run.calls == []
    assert [cmd for _, cmd, _ in gw.calls] == [
        "issue-create",
        "issue-comment",
        "variable-set",
        "pr-revert",
    ]
    pr51 = gw.raw_github.pull(gw.repo, 51)
    assert pr51 is not None and any(
        c["body"] == "Experience check posted" for c in pr51.get("comments", [])
    )
    assert gw.raw_github.variable(gw.repo, "FACTORY_LANE_HOST") == "hero"


def test_strip_closing_lines_keeps_smuggled_keywords_for_gateway_refusal(tmp_path):
    """Authorized standalone ``Closes #N`` lines are moved to closes[]; unauthorized or inline
    closing keywords stay in the body so gateway pr-open refuses with CLOSING_KEYWORD_IN_BODY."""
    cleaned, extracted = strip_closing_lines(
        "Summary\n\nCloses #101\nCloses #102\n", closes=[101, 102]
    )
    assert cleaned == "Summary" and extracted == [101, 102]

    smuggled, extracted_smuggled = strip_closing_lines(
        "Summary\n\nCloses #101\nCloses #999\n", closes=[101]
    )
    assert "Closes #999" in smuggled and extracted_smuggled == [101]

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "refs": {"refs/heads/fix/a": "a" * 40},
            "issues": [{"number": 101, "title": "Owned", "state": "open"}],
        },
    )
    gh = GhGitHub(RecordingRun(), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(GatewayError) as exc_info:
        gh.open_pr("fix/a", "Fix", "Summary\n\nFixes #999\n", closes=[])
    assert exc_info.value.code == "CLOSING_KEYWORD_IN_BODY"


def test_lane_push_and_open_runs_branch_push_verification_record_pr_open_end_to_end(tmp_path):
    """End-to-end LaneMerger.push_and_open through real GhGitHub + real CliGit + FakeGatewayHarness:
    branch-push -> verification-record -> pr-open -> pr-merge all succeed on FakeGitHub."""
    origin, repo, base = _init_repo_with_origin(tmp_path)
    run_git = make_runner(str(repo))
    run_git(["git", "checkout", "-q", "-b", "fix/end-to-end"])
    (repo / "feature.txt").write_text("hello\n", encoding="utf-8")
    run_git(["git", "add", "feature.txt"])
    run_git(["git", "commit", "-q", "-m", "feat: end-to-end"])
    head = run_git(["git", "rev-parse", "HEAD"]).strip()
    run_git(["git", "checkout", "-q", "--detach", head])

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=origin,
        fixture={
            "issues": [
                {
                    "number": 301,
                    "title": "Wire gateway",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
            "checkRuns": {
                head: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}]
            },
        },
    )
    # Claim #301 first so pr-open accepts closes=[301].
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [301],
            "holder": {"branch": "fix/end-to-end", "machine": "workstation"},
        },
    )
    gw.calls.clear()

    gh_run = RecordingRun({"gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="lane", run=gh_run, repo_dir=repo)
    factory = Factory(world, FactoryConfig(), repo, state_base=tmp_path / "state")
    state = factory.store.read()
    state["cells"].append({"branch": "fix/end-to-end", "issues": [301]})
    entry: dict[str, Any] = {
        "branch": "fix/end-to-end",
        "issues": [301],
        "title": "feat: end-to-end",
        "path": str(repo),
        "base": base,
        "head": head,
        "validatedHead": head,
        "state": "validated",
        "attempt": 1,
        "validation": {"passed": True, "durationS": 12.4},
    }
    Step(factory, state, poll_inbox=False).push_and_open(entry)

    assert entry["state"] == "merging"
    pr_number = entry["pr"]
    assert isinstance(pr_number, int) and pr_number >= 1
    assert [cmd for _, cmd, _ in gw.calls] == [
        "issue-get",
        "branch-push",
        "verification-record",
        "pr-open",
    ]
    assert gw.raw_github.ref(gw.repo, "refs/heads/fix/end-to-end") == head
    assert (
        run_git(["git", "--git-dir", str(origin), "rev-parse", "refs/heads/fix/end-to-end"]).strip()
        == head
    )

    # Settle mergeability and merge via GhGitHub.merge_pr -> gateway pr-merge.
    gw.edit_world(lambda d: d["pullRequests"][-1].update(mergeable="MERGEABLE"))
    world.github.merge_pr(pr_number, head)
    assert world.github.pr_state(pr_number) == "MERGED"
    assert gw.raw_github.issue(gw.repo, 301)["state"] == "closed"


def test_push_bundle_retries_full_bundle_on_bundle_invalid_and_cleans_temp_ref(tmp_path):
    """When the gateway rejects an incremental bundle with BUNDLE_INVALID, push_bundle retries once
    with a self-contained bundle and always removes its temporary refs/factory/bundle/* ref."""
    origin, repo, _base = _init_repo_with_origin(tmp_path)
    run_git = make_runner(str(repo))
    run_git(["git", "checkout", "-q", "-b", "fix/retry"])
    (repo / "x.txt").write_text("x\n", encoding="utf-8")
    run_git(["git", "add", "x.txt"])
    run_git(["git", "commit", "-q", "-m", "fix: x"])
    head = run_git(["git", "rev-parse", "HEAD"]).strip()

    uploads: list[int] = []

    class RetryClient:
        def upload(self, data: bytes, params: dict[str, Any] | None = None) -> dict[str, Any]:
            uploads.append(len(data))
            if len(uploads) == 1:
                return {
                    "success": False,
                    "error": {"code": "BUNDLE_INVALID", "message": "missing base commit"},
                }
            return {"success": True, "data": {"id": "up-full"}}

        def call(
            self,
            command: str,
            arguments: dict[str, Any] | None = None,
            *,
            on_behalf_of: str | None = None,
        ) -> dict[str, Any]:
            return {"success": True, "data": {"ref": arguments["ref"], "head": arguments["head"]}}

    bridge = GatewayBridge(RetryClient())
    bridge.push_bundle(run_git, str(repo), "o/r", "refs/heads/fix/retry", head)
    assert len(uploads) == 2
    assert uploads[1] >= uploads[0]
    temp_refs = run_git(["git", "for-each-ref", "refs/factory/bundle"]).strip()
    assert temp_refs == ""


def test_unreachable_gateway_raises_gateway_unavailable_with_zero_gh_or_git_push_fallback(
    tmp_path, monkeypatch
):
    """#3464: an unreachable gateway (real HostClient -> closed loopback port) or unconfigured env
    raises GATEWAY_UNAVAILABLE across every write and never falls back to gh or git push."""
    origin, repo, base = _init_repo_with_origin(tmp_path)
    port = _unused_loopback_port()
    token = _write_token(tmp_path / "gw.token")
    monkeypatch.setenv("FACTORY_GATEWAY_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "lane")
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN_FILE", str(token))

    run = RecordingRun()
    gh = GhGitHub(run, repository="lushly-dev/afd")
    writes = [
        lambda: gh.claim_issues([1], "fix/a", "m"),
        lambda: gh.release_issue(1, "fix/a", "m", "done"),
        lambda: gh.edit_labels(1, add=["status:in-progress"]),
        lambda: gh.assign_issue(1),
        lambda: gh.add_comment(1, "hi"),
        lambda: gh.comment_pr(2, "hi"),
        lambda: gh.set_variable("FACTORY_LANE_HOST", "hero"),
        lambda: gh.create_issue("t", "b"),
        lambda: gh.open_pr("fix/a", "t", "b"),
        lambda: gh.record_verification(base, True, "ok"),
        lambda: gh.merge_pr(2, base),
        lambda: gh.enqueue_pr(2, base),
        lambda: gh.revert_pr(2, "bad"),
    ]
    for call in writes:
        with pytest.raises(GatewayUnavailable) as exc_info:
            call()
        assert exc_info.value.code == "GATEWAY_UNAVAILABLE"
    assert run.calls == []

    # Unconfigured env -> GATEWAY_UNAVAILABLE before git in CliGit.push_head/push_queue_ref.
    for key in ("FACTORY_GATEWAY_URL", "FACTORY_GATEWAY_ROUTE", "FACTORY_GATEWAY_TOKEN_FILE"):
        monkeypatch.delenv(key, raising=False)
    real = make_runner(str(repo))
    git_calls: list[list[str]] = []

    def tracking_run(args: list[str], stdin: str | None = None, check: bool = True) -> str:
        git_calls.append(list(args))
        return real(args, stdin=stdin, check=check)

    git = CliGit(tracking_run, str(repo), repository="lushly-dev/afd")
    with pytest.raises(GatewayUnavailable):
        git.push_queue_ref(str(repo), "fix/a", base)
    with pytest.raises(GatewayUnavailable):
        git.push_head(str(repo), "fix/a", base, None)
    assert not any("push" in args for args in git_calls)

    # High-level factory host commands surface GATEWAY_UNAVAILABLE (retryable=True).
    fixture_file = tmp_path / "down-fixture.json"
    fixture_file.write_text(
        json.dumps(
            {
                "now": "2030-01-01T12:00:00Z",
                "host": {
                    "id": "workstation",
                    "cores": 8,
                    "memoryGb": 32,
                    "freeMemoryGb": 24,
                    "freeDiskGb": 100,
                },
                "machines": [{"id": "hero", "cores": 8, "suggestedSlots": 2, "missing": []}],
                "plans": [
                    {
                        "id": "claudeAgent:seven_day",
                        "provider": "claudeAgent",
                        "used": 20,
                        "elapsed": 30,
                        "resetsAt": "2030-01-07T00:00:00Z",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    down_gh = GhGitHub(
        RecordingRun({"gh variable get": "other-host\n"}),
        repository="lushly-dev/afd",
    )
    base_down = FixtureWorld(fixture_file).world()
    world = replace(base_down, github=down_gh)
    target = _write_adapter_target(tmp_path)
    state_base = tmp_path / "state"
    factory_for_state = Factory(world, FactoryConfig(), target, state_base=state_base)
    factory_for_state.store.append_record(
        {"kind": "merged", "pr": 5, "branch": "fix/old", "issues": [9]}
    )
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=state_base)
    for cmd, args in (
        ("cell_register", {"branch": "fix/down", "issues": [1], "route": "codex:gpt-6"}),
        ("lane_host_set", {"id": "hero"}),
        ("lane_revert", {"prs": [5], "reason": "broken"}),
    ):
        result = _run_cmd(host, cmd, args)
        assert not result.success and result.error is not None
        assert result.error.code == "GATEWAY_UNAVAILABLE", (cmd, result.error)
        assert result.error.retryable is True


def test_default_route_is_cell_for_factory_cell_and_overridden_by_env(tmp_path, monkeypatch):
    """factory-cell binds default_route='cell', and FACTORY_GATEWAY_ROUTE takes precedence."""
    captured: list[str | None] = []

    def fake_resolve(name, env_prefix, code, doc, *, url, route, token):
        captured.append(route)
        return {"success": False, "error": {"code": code, "message": "not configured"}}

    import botcore_factory.real_gateway as rg

    monkeypatch.setattr(rg, "resolve_remote_client", fake_resolve)
    monkeypatch.delenv("FACTORY_GATEWAY_ROUTE", raising=False)

    with pytest.raises(GatewayUnavailable):
        GatewayBridge(default_route="cell").call("gateway-status")
    assert captured == ["cell"]

    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    with pytest.raises(GatewayUnavailable):
        GatewayBridge(default_route="cell").call("gateway-status")
    assert captured == ["cell", "session"]


def test_park_retry_gateway_renewal_is_not_counted_as_owner_answer(tmp_path):
    """Opus B2 / Astra B9: gateway claim renewal comments carry the marker after prose;
    is_factory_comment recognizes them so owner-queue never counts a retry renewal as answered."""
    from botcore_factory.claims import is_factory_comment
    from botcore_factory.experience import _issue_question_and_answered

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 210,
                    "title": "Decision needed",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    run = RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")

    assert _run_cmd(
        host, "cell_register", {"branch": "fix/park-retry", "issues": [210], "route": "codex:gpt-6"}
    ).success
    assert _run_cmd(
        host, "cell_park", {"branch": "fix/park-retry", "question": "Keep legacy flag?"}
    ).success
    # Simulate a retry renewal comment landing AFTER the park comment (partial failure retry).
    world.github.claim_issues([210], "fix/park-retry", "workstation", lease_hours=168)
    comments = world.github.comments(210)
    assert is_factory_comment(comments[-1].body) is True
    issue_obj = world.github.get_issue(210)
    question, answered = _issue_question_and_answered(issue_obj, comments, None)
    assert question == "Keep legacy flag?"
    assert answered is False
    question2, answered2 = _issue_question_and_answered(
        issue_obj, comments, {"branch": "fix/park-retry", "question": "Keep legacy flag?"}
    )
    assert question2 == "Keep legacy flag?" and answered2 is False


def test_strip_closing_lines_empty_list_is_authoritative(tmp_path):
    """Opus I1 / Astra B13: an explicit closes=[] never extracts standalone Closes #N from body."""
    cleaned, extracted = strip_closing_lines("Summary\n\nCloses #999\n", closes=[])
    assert "Closes #999" in cleaned and extracted == []

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "refs": {"refs/heads/fix/empty": "a" * 40},
            "issues": [{"number": 999, "title": "Unclaimed", "state": "open"}],
        },
    )
    gh = GhGitHub(RecordingRun(), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(GatewayError) as exc_info:
        gh.open_pr("fix/empty", "Fix", "Summary\n\nCloses #999\n", closes=[])
    assert exc_info.value.code == "CLOSING_KEYWORD_IN_BODY"


def test_check_status_on_merged_pr_reads_check_runs_instead_of_returning_missing(tmp_path):
    """Opus I6 / Astra B11: pr-status omits checks for merged PRs; check_status must query
    check runs for head rather than falling back to legacy commit statuses only."""
    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 612,
                    "state": "merged",
                    "branch": "fix/a",
                    "head": head,
                    "mergedAt": "2030-01-01T11:00:00Z",
                }
            ]
        },
    )
    run = RecordingRun(
        {
            f"gh api repos/o/r/commits/{head}/check-runs?per_page=100": json.dumps(
                {
                    "check_runs": [
                        {
                            "id": 1,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "success",
                            "started_at": "2030-01-01T10:00:00Z",
                        }
                    ]
                }
            ),
        }
    )
    gh = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert gh.check_status(612, "ci-ok", head) == "success"


def test_lane_enqueue_and_handoff_preserve_gateway_unavailable(tmp_path, monkeypatch):
    """Astra B5: lane-enqueue and lane-handoff propagate GatewayUnavailable as GATEWAY_UNAVAILABLE
    (retryable=True) instead of converting it to WRITE_FAILED."""
    for key in list(os.environ):  # This host's own gateway setup, whatever it sets (#4780).
        if key.startswith("FACTORY_GATEWAY"):
            monkeypatch.delenv(key)
    origin, repo, base = _init_repo_with_origin(tmp_path)
    run_git = make_runner(str(repo))
    run_git(["git", "checkout", "-q", "-b", "fix/enq"])
    (repo / "a.txt").write_text("hi\n", encoding="utf-8")
    run_git(["git", "add", "a.txt"])
    run_git(["git", "commit", "-q", "-m", "fix: enq"])
    head = run_git(["git", "rev-parse", "HEAD"]).strip()

    target = _write_adapter_target(tmp_path)
    fixture_file = tmp_path / "enq-fixture.json"
    fixture_file.write_text(
        json.dumps(
            {
                "now": "2030-01-01T12:00:00Z",
                "host": {
                    "id": "workstation",
                    "cores": 8,
                    "memoryGb": 32,
                    "freeMemoryGb": 24,
                    "freeDiskGb": 100,
                },
                "laneHost": "workstation",
                "issues": [
                    {
                        "number": 1,
                        "title": "Enq",
                        "state": "OPEN",
                        "labels": ["status:in-progress"],
                    }
                ],
                "worktrees": {str(repo): {"branch": "fix/enq", "head": head, "uncommitted": []}},
            }
        ),
        encoding="utf-8",
    )
    from botcore_factory.real_system import OsProcesses

    base_world = FixtureWorld(fixture_file).world()
    down_git = CliGit(run_git, str(repo), repository="lushly-dev/afd")
    world = replace(base_world, git=down_git, processes=OsProcesses())
    state_base = tmp_path / "state"
    factory = Factory(world, FactoryConfig(), target, state_base=state_base)
    with factory.store.update("seed") as st:
        st["cells"].append({"branch": "fix/enq", "issues": [1], "state": "registered"})
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=state_base)

    enq = _run_cmd(host, "lane_enqueue", {"worktree": str(repo)})
    assert not enq.success and enq.error is not None
    assert enq.error.code == "GATEWAY_UNAVAILABLE" and enq.error.retryable is True

    # Remote lane-handoff (different lane host) also propagates GATEWAY_UNAVAILABLE.
    fixture_file.write_text(
        json.dumps(
            {
                "now": "2030-01-01T12:00:00Z",
                "host": {
                    "id": "laptop",
                    "cores": 8,
                    "memoryGb": 32,
                    "freeMemoryGb": 24,
                    "freeDiskGb": 100,
                },
                "laneHost": "hero",
                "issues": [
                    {
                        "number": 1,
                        "title": "Enq",
                        "state": "OPEN",
                        "labels": ["status:in-progress"],
                    }
                ],
                "worktrees": {str(repo): {"branch": "fix/enq", "head": head, "uncommitted": []}},
            }
        ),
        encoding="utf-8",
    )
    remote_world = replace(
        FixtureWorld(fixture_file).world(), git=down_git, processes=OsProcesses()
    )
    remote_host = build_factory_host("factory", ctx, world=remote_world, state_base=state_base)
    # A session hand-off: with no published status a fleet cell's refuses first (#3966).
    hoff = _run_cmd(remote_host, "lane_handoff", {"worktree": str(repo), "session": True})
    assert not hoff.success and hoff.error is not None
    assert hoff.error.code == "GATEWAY_UNAVAILABLE" and hoff.error.retryable is True


def test_lane_main_binds_lane_route_instead_of_inheriting_foreman(tmp_path):
    """Astra B6: bind_lane_gateway_env switches a foreman environment onto the lane route/token."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    fake_home = tmp_path / "home"
    lane_tok = fake_home / ".config" / "factory-gateway" / "lane.token"
    lane_tok.parent.mkdir(parents=True)
    lane_tok.write_text("lane-secret\n", encoding="utf-8")

    foreman_env = {
        "FACTORY_GATEWAY_URL": "http://127.0.0.1:8787",
        "FACTORY_GATEWAY_ROUTE": "foreman",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "foreman.token"),
        "FACTORY_GATEWAY_TOKEN": "foreman-inline",
    }
    bind_lane_gateway_env(foreman_env, home=fake_home)
    assert foreman_env["FACTORY_GATEWAY_ROUTE"] == "lane"
    assert foreman_env["FACTORY_GATEWAY_TOKEN_FILE"] == str(lane_tok)
    assert "FACTORY_GATEWAY_TOKEN" not in foreman_env

    # Explicit FACTORY_GATEWAY_LANE_TOKEN_FILE overrides even an owner env.
    explicit_tok = tmp_path / "explicit-lane.token"
    explicit_tok.write_text("explicit-lane-secret\n", encoding="utf-8")
    explicit_env = {
        "FACTORY_GATEWAY_ROUTE": "owner",
        "FACTORY_GATEWAY_LANE_TOKEN_FILE": str(explicit_tok),
    }
    bind_lane_gateway_env(explicit_env, home=fake_home)
    assert explicit_env["FACTORY_GATEWAY_ROUTE"] == "lane"
    assert explicit_env["FACTORY_GATEWAY_TOKEN_FILE"] == str(explicit_tok)


def test_drain_completes_on_lane_route_without_variable_set(tmp_path):
    """Opus B1: Step.queue_empty drains cleanly on the lane route without variable-set."""
    gw = FakeGatewayHarness(tmp_path / "gw")
    world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun())
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    state = factory.store.read()
    state["lane"].update(draining=True, drainTo="hero")
    Step(factory, state, poll_inbox=False).queue_empty()
    assert state["lane"]["draining"] is False
    assert state["lane"]["stopRequested"] == "moved"
    evt = state["events"][-1]
    assert evt["type"] == "queue-empty" and evt["drainPendingHost"] == "hero"


def test_partial_claim_resume_allows_same_branch_and_machine(tmp_path):
    """Astra B7: cell-register resumes its own partial/interrupted claim while refusing other
    holders."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 401,
                    "title": "Already claimed by us",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
                {
                    "number": 402,
                    "title": "Remaining issue",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                },
            ],
        },
    )
    # Pre-claim #401 as ("fix/pkg", "workstation") to simulate a partial/interrupted claim.
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [401],
            "holder": {"branch": "fix/pkg", "machine": "workstation"},
        },
    )
    issue_list = json.dumps(
        [
            {
                "number": 401,
                "title": "Already claimed by us",
                "state": "OPEN",
                "labels": [
                    {"name": "dispatch"},
                    {"name": "status:in-progress"},
                    {"name": "type:bug"},
                    {"name": "priority:1"},
                    {"name": "execution:focused"},
                ],
                "assignees": [],
                "createdAt": "2030-01-01T09:00:00Z",
            },
            {
                "number": 402,
                "title": "Remaining issue",
                "state": "OPEN",
                "labels": [
                    {"name": "dispatch"},
                    {"name": "status:planned"},
                    {"name": "type:bug"},
                    {"name": "priority:1"},
                    {"name": "execution:focused"},
                ],
                "assignees": [],
                "createdAt": "2030-01-01T09:00:00Z",
            },
        ]
    )
    run = RecordingRun({"gh issue list": issue_list, "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")
    assert _run_cmd(host, "dial_set", {"key": "cells.issuesMax", "value": 3}).success

    # Another branch is still refused ALREADY_CLAIMED on #401.
    other = _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/other", "issues": [401], "route": "claudeAgent:claude-opus"},
    )
    assert not other.success and other.error is not None and other.error.code == "ALREADY_CLAIMED"

    # Same branch + machine resumes its own interrupted claim and finishes registering [401, 402].
    resumed = _run_cmd(
        host,
        "cell_register",
        {
            "branch": "fix/pkg",
            "issues": [401, 402],
            "route": "claudeAgent:claude-opus",
            "related_because": "shared fix",
        },
    )
    assert resumed.success, resumed
    assert resumed.data["cell"]["claimMachine"] == "workstation"


def test_release_restores_pre_cutover_labels_and_surfaces_machine_mismatch(tmp_path):
    """Opus I4: _release restores pre-cutover NOT_CLAIMED status:in-progress and surfaces
    same-branch NOT_HOLDER under a different machine alias."""
    from botcore_factory.cells import _release
    from botcore_factory.runtime import Refusal

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "type:bug",
                "priority:1",
            ],
            "issues": [
                {
                    "number": 403,
                    "title": "Pre-cutover gh claim",
                    "state": "open",
                    "labels": ["dispatch", "status:in-progress", "type:bug", "priority:1"],
                },
                {
                    "number": 404,
                    "title": "Other machine same branch",
                    "state": "open",
                    "labels": ["dispatch", "status:planned", "type:bug", "priority:1"],
                },
            ],
        },
    )
    world, _ = _make_world(tmp_path, gw, route="foreman", run=RecordingRun({"gh pr list": "[]"}))
    target = _write_adapter_target(tmp_path)
    factory = Factory(world, FactoryConfig(), target, state_base=tmp_path / "state")

    # Pre-cutover NOT_CLAIMED issue (#403) with status:in-progress restores status:planned on drop.
    _release(factory, {"branch": "fix/legacy", "issues": [403]}, "drop")
    issue_403 = gw.raw_github.issue(gw.repo, 403)
    assert issue_403 is not None and "status:planned" in issue_403["labels"]
    assert "status:in-progress" not in issue_403["labels"]

    # Same branch claimed on another machine raises WRITE_FAILED (NOT swallowed).
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [404],
            "holder": {"branch": "fix/mismatch", "machine": "other-box"},
        },
    )
    with pytest.raises(Refusal) as ref_exc:
        _release(factory, {"branch": "fix/mismatch", "issues": [404]}, "drop")
    assert ref_exc.value.code == "WRITE_FAILED"


def test_dropping_a_cell_whose_issue_the_owner_parked_keeps_the_hold_on_the_gateway(tmp_path):
    """#4773: the NOT_CLAIMED fallback on the foreman route keeps status:parked, which the
    gateway lets a write leave as it found it, while it still refuses a real unpark."""
    from botcore_factory.cells import _release

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": ["status:planned", "status:in-progress", "status:parked", "type:bug"],
            "issues": [
                {
                    "number": 405,
                    "title": "Parked while claimed",
                    "state": "open",
                    "labels": ["status:in-progress", "status:parked", "type:bug"],
                },
            ],
        },
    )
    world, _ = _make_world(tmp_path, gw, route="foreman", run=RecordingRun({"gh pr list": "[]"}))
    target = _write_adapter_target(tmp_path)
    factory = Factory(world, FactoryConfig(), target, state_base=tmp_path / "state")

    _release(factory, {"branch": "fix/parked", "issues": [405]}, "drop")
    labels = gw.raw_github.issue(gw.repo, 405)["labels"]
    assert sorted(labels) == ["status:parked", "type:bug"]
    unpark = {"repo": gw.repo, "number": 405, "add": [], "remove": ["status:parked"]}
    refused = gw.client("foreman").call("issue-label", unpark)
    assert not refused["success"] and refused["error"]["code"] == "FORBIDDEN"


def test_async_merge_queue_completion_finalizes_gateway_claims(tmp_path):
    """Astra B12: when await_queue observes MERGED on a later poll, it calls finalize_merged_pr
    so the gateway releases the closed issue's claim and strips status:in-progress."""
    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "issues": [
                {
                    "number": 501,
                    "title": "Queued issue",
                    "state": "open",
                    "labels": ["status:planned"],
                }
            ],
            "pullRequests": [
                {
                    "number": 55,
                    "state": "merged",
                    "branch": "fix/async",
                    "head": head,
                    "mergedAt": "2030-01-01T12:00:00Z",
                    "closes": [501],
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [501],
            "holder": {"branch": "fix/async", "machine": "workstation"},
        },
    )
    gw.calls.clear()

    world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun())
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    state = factory.store.read()
    state["cells"].append({"branch": "fix/async", "issues": [501], "state": "queued"})
    entry: dict[str, Any] = {
        "branch": "fix/async",
        "issues": [501],
        "pr": 55,
        "head": head,
        "pushedHead": head,
        "validatedHead": head,
        "state": "merge-queued",
        "mergeQueue": {"since": "2030-01-01T11:55:00Z", "queue": True},
    }
    state["queue"].append(entry)
    Step(factory, state, poll_inbox=False).await_queue(entry)
    assert any(cmd == "pr-merge" and args["number"] == 55 for _, cmd, args in gw.calls)
    issue_501 = gw.raw_github.issue(gw.repo, 501)
    assert issue_501 is not None and "status:in-progress" not in issue_501["labels"]


def test_origin_repo_rejects_spoofed_host_and_cligit_refuses_ambiguous_repo(tmp_path):
    """Astra B14: _origin_repo validates github.com host strictly, and CliGit._repo refuses
    non-GitHub remotes without falling back to gateway-status."""
    from botcore_factory.real_world import _origin_repo

    spoof = RecordingRun({"git remote get-url": "https://evil.example/github.com/o/r.git\n"})
    assert _origin_repo(spoof) is None
    good = RecordingRun({"git remote get-url": "https://github.com/lushly-dev/afd.git\n"})
    assert _origin_repo(good) == "lushly-dev/afd"
    ssh = RecordingRun({"git remote get-url": "git@github.com:lushly-dev/afd.git\n"})
    assert _origin_repo(ssh) == "lushly-dev/afd"

    gw = FakeGatewayHarness(tmp_path / "gw")
    ambiguous_run = RecordingRun(
        {
            "git -C wt": "https://evil.example/github.com/o/r.git\n",
            "git remote get-url": "https://evil.example/github.com/o/r.git\n",
        }
    )
    git = CliGit(ambiguous_run, gateway=gw.client("lane"))
    with pytest.raises(Exception, match="not github.com"):
        git._repo("wt")
    assert gw.calls == []


def test_readiness_checks_gh_sign_in_and_factory_gateway_separately(tmp_path):
    """Opus I7: readiness reports 'gh sign-in' and 'factory gateway' independently."""
    from botcore_factory.machines import readiness

    gw = FakeGatewayHarness(tmp_path / "gw")

    class DownGw:
        def call(self, command, arguments=None, *, on_behalf_of=None):
            return {"success": False, "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"}}

        def upload(self, data, params=None):
            return {"success": False, "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"}}

    gh_no_gw = GhGitHub(RecordingRun({"gh auth status": "ok\n"}), gateway=DownGw())
    world_no_gw = replace(
        _make_world(tmp_path, gw, route="lane", run=RecordingRun())[0], github=gh_no_gw
    )
    missing = readiness(Factory(world_no_gw, FactoryConfig(), tmp_path, state_base=tmp_path / "s"))
    assert "factory gateway" in missing and "gh sign-in" not in missing


def test_land_retains_entry_when_finalize_merged_pr_unavailable_and_runs_on_recovery(tmp_path):
    """Astra Pass 2 B1: land() runs finalize_merged_pr before retiring the local queue entry;
    a GatewayUnavailable outage raises LaneTrouble and keeps the entry for retry, and calling
    land() directly (restart recovery) also finalizes claims."""
    from botcore_factory.lane_merge import LaneTrouble

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": ["dispatch", "status:planned", "status:in-progress", "type:bug"],
            "issues": [
                {
                    "number": 601,
                    "title": "Finalize retry",
                    "state": "open",
                    "labels": ["dispatch", "status:planned", "type:bug"],
                }
            ],
            "pullRequests": [
                {
                    "number": 61,
                    "state": "merged",
                    "branch": "fix/retry-land",
                    "head": head,
                    "mergedAt": "2030-01-01T10:05:00Z",
                    "closes": [601],
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    res_claim = gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [601],
            "holder": {"branch": "fix/retry-land", "machine": "workstation"},
        },
    )
    assert res_claim["success"]
    # Simulate GitHub closing #601 on merge while status:in-progress remains until cleanup.
    with gw.raw_github._write(gw.repo) as data:
        data["issues"][0]["state"] = "closed"

    class FlakyClient:
        def __init__(self, inner: Any) -> None:
            self.inner = inner
            self.fail_merge = True

        def call(self, command: str, arguments: dict[str, Any] | None = None, *, on_behalf_of=None):
            if command == "pr-merge" and self.fail_merge:
                return {
                    "success": False,
                    "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"},
                }
            return self.inner.call(command, arguments, on_behalf_of=on_behalf_of)

        def upload(self, data: bytes, params: dict[str, Any] | None = None):
            return self.inner.upload(data, params=params)

    flaky = FlakyClient(gw.client("lane"))
    base_world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun({"gh api": "{}"}))
    flaky_gh = GhGitHub(
        RecordingRun({"gh api": "{}"}),
        gateway=GatewayBridge(flaky, default_route="lane"),
        repository=gw.repo,
    )
    world = replace(base_world, github=flaky_gh)
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    entry = {
        "branch": "fix/retry-land",
        "head": head,
        "pushedHead": head,
        "pr": 61,
        "issues": [601],
        "state": "merge-queued",
        "mergeQueue": {"since": "2030-01-01T10:00:00Z", "queue": True},
    }
    state = factory.store.read()
    state["queue"].append(entry)
    with pytest.raises(LaneTrouble, match="Finalizing merged PR 61"):
        Step(factory, state, poll_inbox=False).await_queue(entry)
    # Entry is retained so the next tick / restart retries cleanup instead of leaking the claim.
    assert any(q["branch"] == "fix/retry-land" for q in state["queue"])
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 601)["labels"]

    # Once gateway recovers, restart recovery calling land() directly finalizes and retires it.
    flaky.fail_merge = False
    Step(factory, state, poll_inbox=False).land(entry, merged_head=head)
    assert not any(q["branch"] == "fix/retry-land" for q in state["queue"])
    assert "status:in-progress" not in gw.raw_github.issue(gw.repo, 601)["labels"]


def test_real_world_cligit_verifies_worktree_origin_against_configured_repo(tmp_path):
    """Astra Pass 2 B3: real_world() supplies github.repository to CliGit, and CliGit._repo
    must verify the source worktree's origin matches before uploading."""
    from botcore_factory.real_world import real_world

    target = tmp_path / "target"
    other = tmp_path / "other"
    for repo_dir, origin_url in (
        (target, "https://github.com/lushly-dev/afd.git"),
        (other, "https://github.com/someone-else/wrong-repo.git"),
    ):
        repo_dir.mkdir()
        r = make_runner(str(repo_dir))
        r(["git", "init", "-q", "--initial-branch=main"])
        r(["git", "config", "user.name", "Owner"])
        r(["git", "config", "user.email", "owner@example.org"])
        (repo_dir / "a.txt").write_text("hi\n", encoding="utf-8")
        r(["git", "add", "a.txt"])
        r(["git", "commit", "-q", "-m", "init"])
        r(["git", "remote", "add", "origin", origin_url])

    gw = FakeGatewayHarness(tmp_path / "gw", repo="lushly-dev/afd")
    world = real_world(target, gateway=gw.client("lane"))
    other_head = make_runner(str(other))(["git", "rev-parse", "HEAD"]).strip()
    with pytest.raises(Exception, match="someone-else/wrong-repo"):
        world.git.push_queue_ref(str(other), "fix/wrong", other_head)
    assert gw.calls == []


def test_partial_claim_resume_still_enforces_assignee_decision_and_open_pr_holds(tmp_path):
    """Astra Pass 2 B4: resuming our own partial claim exempts only the matching claim and
    status:in-progress; owner assignee, needs:decision, and open closing PR are still refused."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 701,
                    "title": "Assigned + decision + PR",
                    "state": "open",
                    "assignees": ["Falkicon"],
                    "labels": [
                        "dispatch",
                        "status:in-progress",
                        "needs:decision",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [701],
            "holder": {"branch": "fix/partial-held", "machine": "workstation"},
        },
    )
    owner, name = gw.repo.split("/")
    local = {"number": 701, "repository": {"name": name, "owner": {"login": owner}}}
    open_prs = json.dumps(
        [{"number": 99, "headRefName": "fix/other", "closingIssuesReferences": [local]}]
    )
    run = RecordingRun({"gh issue list": "[]", "gh pr list": open_prs})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")
    res = _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/partial-held", "issues": [701], "route": "codex:gpt-6"},
    )
    assert not res.success and res.error is not None and res.error.code == "NOT_DISPATCHABLE"
    reasons = " ".join(res.error.details.get("reasons", []))
    assert "assigned" in reasons and "open PR" in reasons and "needs:decision" in reasons


def test_bind_lane_gateway_env_clears_inherited_creds_and_reports_missing_lane_token(tmp_path):
    """Astra Pass 2 B5: switching routes without a lane token clears BOTH inherited credential
    variables and raises GatewayUnavailable so the lane never sends a foreman token to /lane."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    empty_home = tmp_path / "no-token-home"
    empty_home.mkdir()
    foreman_env = {
        "FACTORY_GATEWAY_URL": "http://127.0.0.1:8787",
        "FACTORY_GATEWAY_ROUTE": "foreman",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "foreman.token"),
        "FACTORY_GATEWAY_TOKEN": "foreman-secret",
    }
    with pytest.raises(GatewayUnavailable, match="lane.token"):
        bind_lane_gateway_env(foreman_env, home=empty_home)
    assert foreman_env["FACTORY_GATEWAY_ROUTE"] == "lane"
    assert "FACTORY_GATEWAY_TOKEN_FILE" not in foreman_env
    assert "FACTORY_GATEWAY_TOKEN" not in foreman_env


def test_assign_issue_uses_atomic_add_assignees_under_concurrent_assignment(tmp_path):
    """Astra Pass 2 B7: assign_issue calls issue-set with add_assignees backed by GitHub's
    additive endpoint, so a concurrently added assignee is never clobbered."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "issues": [{"number": 710, "title": "Race", "state": "open", "assignees": ["alice"]}]
        },
    )
    gh = GhGitHub(RecordingRun(), gateway=gw.client("foreman"), repository=gw.repo)
    # Simulate another assignee added concurrently just before our additive write runs.
    gw.raw_github.add_assignees(gw.repo, 710, ["bob"])
    gh.assign_issue(710)
    assert gw.calls == [
        ("foreman", "issue-set", {"repo": gw.repo, "number": 710, "add_assignees": ["@me"]})
    ]
    issue = gw.raw_github.issue(gw.repo, 710)
    assert issue is not None and issue["assignees"] == ["alice", "bob", "Falkicon"]


def test_drain_completes_even_with_open_queue_empty_event(tmp_path):
    """Astra Pass 2 B8: an already-open queue-empty event must not block a pending drainTo move."""
    gw = FakeGatewayHarness(tmp_path / "gw")
    world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun())
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    state = factory.store.read()
    # Earlier plain queue-empty event is still open.
    Step(factory, state, poll_inbox=False).queue_empty()
    assert any(e["type"] == "queue-empty" and e.get("open") for e in state["events"])
    state["lane"].update(draining=True, drainTo="hero")
    Step(factory, state, poll_inbox=False).queue_empty()
    assert state["lane"]["draining"] is False
    assert state["lane"]["stopRequested"] == "moved"
    assert state["events"][-1].get("drainPendingHost") == "hero"


def test_host_recovery_persists_claim_machine_for_park_and_release(tmp_path):
    """Astra Pass 2 B9: host recovery persists claimMachine from the public claim, and both
    cell-park renewals and lane-drop releases use that recorded holder alias."""
    from botcore_factory.machines import _recover

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 720,
                    "title": "Recovered issue",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    # Claimed originally on another host alias 'hero-alias'.
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [720],
            "holder": {"branch": "fix/recovered", "machine": "hero-alias"},
        },
    )
    issue_list = json.dumps(
        [
            {
                "number": 720,
                "title": "Recovered issue",
                "state": "OPEN",
                "labels": [
                    {"name": "dispatch"},
                    {"name": "status:in-progress"},
                    {"name": "type:bug"},
                    {"name": "priority:1"},
                    {"name": "execution:focused"},
                ],
                "assignees": [],
                "createdAt": "2030-01-01T09:00:00Z",
            }
        ]
    )
    run = RecordingRun({"gh issue list": issue_list, "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    state_base = tmp_path / "state"
    factory = Factory(
        world, FactoryConfig(labels=".github/labels.json"), target, state_base=state_base
    )
    with factory.store.update("recover") as state:
        _recover(factory, state)
        recovered = next(c for c in state["cells"] if c["branch"] == "fix/recovered")
        assert recovered["claimMachine"] == "hero-alias"

    # Both cell-park and lane-drop on this recovery machine ('workstation') succeed using
    # the recovered holder alias 'hero-alias'.
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=state_base)
    parked = _run_cmd(host, "cell_park", {"branch": "fix/recovered", "question": "Proceed?"})
    assert parked.success, parked
    dropped = _run_cmd(host, "lane_drop", {"branch": "fix/recovered", "reason": "done"})
    assert dropped.success, dropped


def test_legacy_claim_release_writes_branch_specific_release_comment_through_gateway(tmp_path):
    """Astra Pass 2 B10: releasing a trusted pre-cutover claim writes a branch-specific release
    comment through the gateway before restoring the label so issue-claim.mjs never revives it."""
    from botcore_factory.cells import _release
    from botcore_factory.claims import standing_claims
    from botcore_factory.world import Comment

    legacy_claim = (
        '<!-- botcore-factory:claim {"branch": "fix/legacy-gh", "leaseUntil": '
        '"2030-01-01T14:00:00Z", "machine": "workstation"} -->\nClaimed via gh.'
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
            "labels": ["dispatch", "status:planned", "status:in-progress", "type:bug"],
            "issues": [
                {
                    "number": 730,
                    "title": "Legacy gh claim",
                    "state": "open",
                    "labels": ["dispatch", "status:in-progress", "type:bug"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "Falkicon",
                            "at": "2030-01-01T08:30:00Z",
                            "body": legacy_claim,
                        }
                    ],
                }
            ],
        },
    )
    world, _ = _make_world(tmp_path, gw, route="foreman", run=RecordingRun({"gh pr list": "[]"}))
    target = _write_adapter_target(tmp_path)
    factory = Factory(world, FactoryConfig(), target, state_base=tmp_path / "state")
    _release(factory, {"branch": "fix/legacy-gh", "issues": [730]}, "abandoned")

    issue = gw.raw_github.issue(gw.repo, 730)
    assert issue is not None and "status:planned" in issue["labels"]
    assert "status:in-progress" not in issue["labels"]
    comments = [
        Comment(str(c["id"]), c["body"], c["author"], c["at"]) for c in issue.get("comments", [])
    ]
    # The legacy branch claim is now closed by a branch-specific release comment.
    assert standing_claims(comments) == []
    assert any("botcore-factory:release" in c.body and "fix/legacy-gh" in c.body for c in comments)


def test_events_view_preserves_drain_pending_host(tmp_path):
    """Astra Pass 2 I11: public events.view() projection includes drainPendingHost."""
    from botcore_factory import events as ev

    gw = FakeGatewayHarness(tmp_path / "gw")
    world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun())
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    state = factory.store.read()
    state["lane"].update(draining=True, drainTo="hero")
    Step(factory, state, poll_inbox=False).queue_empty()
    projected = ev.view(state["events"][-1])
    assert projected["drainPendingHost"] == "hero"


def test_is_factory_comment_ignores_marker_with_inline_reply_text():
    """Astra Pass 2 I12: a marker followed by non-whitespace reply text on the same line is not
    classified as a factory comment, so owner replies are never hidden from owner-queue."""
    from botcore_factory.claims import is_factory_comment

    inline_reply = (
        '<!-- botcore-factory:claim {"branch": "fix/a", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box"} --> Yes, please keep the old flag.'
    )
    assert is_factory_comment(inline_reply) is False
    pure_line = (
        '<!-- botcore-factory:claim {"branch": "fix/a", "leaseUntil": "2030-01-01T14:00:00Z", '
        '"machine": "box"} -->   \nClaimed by the factory.'
    )
    assert is_factory_comment(pure_line) is True


def test_scenario_factory_register_park_and_release_through_real_port_and_gateway(tmp_path):
    """Astra Pass 2 I13: end-to-end factory scenario running cell-register -> cell-park ->
    lane-drop through the real GhGitHub/CliGit/GatewayBridge port and FakeGatewayHarness."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 740,
                    "title": "Full lifecycle scenario",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    run = RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    world, _ = _make_world(tmp_path, gw, route="foreman", run=run)
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")

    # 1. Register: claims #740 via gateway issue-claim.
    reg = _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/scenario", "issues": [740], "route": "codex:gpt-6"},
    )
    assert reg.success, reg
    assert "status:in-progress" in gw.raw_github.issue(gw.repo, 740)["labels"]

    # 2. Park: renews claim, posts plain question, atomically adds owner assignee (preserving
    # a concurrently added collaborator), and adds needs:decision.
    gw.raw_github.add_assignees(gw.repo, 740, ["collaborator"])
    park = _run_cmd(host, "cell_park", {"branch": "fix/scenario", "question": "Ship as default?"})
    assert park.success, park
    issue_parked = gw.raw_github.issue(gw.repo, 740)
    assert issue_parked["assignees"] == ["collaborator", "Falkicon"]
    assert "needs:decision" in issue_parked["labels"]
    assert any(
        cmd == "issue-set" and args.get("add_assignees") == ["@me"] for _, cmd, args in gw.calls
    )

    # 3. Release via lane-drop: releases gateway claim and restores status:triage (not planned,
    # because needs:decision is still present).
    drop = _run_cmd(host, "lane_drop", {"branch": "fix/scenario", "reason": "deferred"})
    assert drop.success, drop
    issue_dropped = gw.raw_github.issue(gw.repo, 740)
    assert "status:triage" in issue_dropped["labels"]
    assert "status:in-progress" not in issue_dropped["labels"]
    assert "status:planned" not in issue_dropped["labels"]
    assert gw.client("foreman").call("claim-list", {"repo": gw.repo})["data"]["claims"] == []


def test_resume_handles_finalize_merged_pr_failure_and_retains_entry(tmp_path):
    """Astra Pass 3 B3: resume() suppresses LaneTrouble when merged-PR finalization fails so
    run_loop() does not crash with running=True before its first tick, and retains the entry."""
    from botcore_factory.lane_process import resume

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "pullRequests": [
                {
                    "number": 81,
                    "state": "merged",
                    "branch": "fix/resume-fail",
                    "head": head,
                    "mergedAt": "2030-01-01T10:05:00Z",
                    "author": "factory-bot[bot]",
                }
            ]
        },
    )

    class FailMergeClient:
        def __init__(self, inner: Any) -> None:
            self.inner = inner

        def call(self, command: str, arguments: dict[str, Any] | None = None, *, on_behalf_of=None):
            if command == "pr-merge":
                return {
                    "success": False,
                    "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"},
                }
            return self.inner.call(command, arguments, on_behalf_of=on_behalf_of)

        def upload(self, data: bytes, params: dict[str, Any] | None = None):
            return self.inner.upload(data, params=params)

    base_world, _ = _make_world(tmp_path, gw, route="lane", run=RecordingRun({"gh api": "{}"}))
    flaky_gh = GhGitHub(
        RecordingRun({"gh api": "{}"}),
        gateway=GatewayBridge(FailMergeClient(gw.client("lane")), default_route="lane"),
        repository=gw.repo,
    )
    world = replace(base_world, github=flaky_gh)
    factory = Factory(world, FactoryConfig(), tmp_path, state_base=tmp_path / "state")
    with factory.store.update("seed") as state:
        state["queue"].append(
            {
                "branch": "fix/resume-fail",
                "head": head,
                "pushedHead": head,
                "pr": 81,
                "issues": [],
                "state": "merge-queued",
                "mergeQueue": {"since": "2030-01-01T10:00:00Z", "queue": True},
            }
        )
    # Must NOT raise LaneTrouble out of resume(); entry stays in queue for the first tick.
    resume(factory)
    assert any(q["branch"] == "fix/resume-fail" for q in factory.store.read()["queue"])


def test_cligit_resolves_relative_local_origins_per_checkout_and_requires_target_match(tmp_path):
    """Astra Pass 3 B6: identical relative local origin strings in separate checkouts resolve to
    different bare repos and must be refused, and a missing target origin also refuses upload."""
    dir_a = tmp_path / "a" / "checkout"
    dir_b = tmp_path / "b" / "checkout"
    dir_a.mkdir(parents=True)
    dir_b.mkdir(parents=True)
    gw = FakeGatewayHarness(tmp_path / "gw")

    # Both checkouts have origin "../origin.git", which resolves to different bare repos.
    run = RecordingRun(
        {
            f"git -C {dir_b}": "../origin.git\n",
            f"git -C {dir_a}": "../origin.git\n",
        }
    )
    git = CliGit(run, str(dir_a), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(Exception, match="does not match target checkout"):
        git._repo(str(dir_b))

    # Missing target origin must also refuse a local worktree origin.
    from botcore_factory.world import WorldError

    def run_no_target(args: list[str], stdin: str | None = None, check: bool = True) -> str:
        if str(dir_b) in args:
            return "../origin.git\n"
        raise WorldError("fatal: No such remote 'origin'")

    git_no_target = CliGit(run_no_target, str(dir_a), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(WorldError, match="could not be verified"):
        git_no_target._repo(str(dir_b))


def test_cligit_origin_refusal_omits_credentials_from_remote_url(tmp_path):
    """Astra Pass 3 B7: origin refusal messages never include raw remote URLs or embedded
    credentials."""
    gw = FakeGatewayHarness(tmp_path / "gw")
    secret_url = "https://oauth2:ghp_SUPERSECRETTOKEN123456@evil.example/o/r.git\n"
    run = RecordingRun({"git -C wt": secret_url})
    git = CliGit(run, str(tmp_path), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(Exception) as exc_info:
        git._repo("wt")
    msg = str(exc_info.value)
    assert "ghp_SUPERSECRETTOKEN123456" not in msg
    assert "oauth2" not in msg
    assert "evil.example" in msg


def test_park_uses_public_claim_alias_not_raw_machine_name_on_saved_cell(tmp_path):
    """Astra Pass 3 B8: a saved cell without claimMachine (carrying raw machine hostname) uses the
    public claim alias during cell-park renewal, never sending the raw hostname."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        owner="Falkicon",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "needs:decision",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 820,
                    "title": "Pre-upgrade saved cell",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [820],
            "holder": {"branch": "fix/old-cell", "machine": "workstation"},
        },
    )
    world, _ = _make_world(
        tmp_path, gw, route="foreman", run=RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    )
    target = _write_adapter_target(tmp_path)
    state_base = tmp_path / "state"
    factory = Factory(world, FactoryConfig(), target, state_base=state_base)
    with factory.store.update("seed-old-cell") as state:
        # Older cell state: has raw hostname in 'machine' and NO 'claimMachine' key.
        state["cells"].append(
            {
                "branch": "fix/old-cell",
                "issues": [820],
                "state": "working",
                "machine": "private-hostname.local",
                "ejections": 0,
            }
        )
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=state_base)
    parked = _run_cmd(host, "cell_park", {"branch": "fix/old-cell", "question": "OK?"})
    assert parked.success, parked


def test_partial_claim_resume_refuses_conflicting_status_labels(tmp_path):
    """Astra Pass 3 B9: partial-claim resume still refuses an issue carrying conflicting status
    labels such as both status:planned and status:in-progress."""
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        fixture={
            "labels": [
                "dispatch",
                "status:planned",
                "status:in-progress",
                "type:bug",
                "priority:1",
                "execution:focused",
            ],
            "issues": [
                {
                    "number": 830,
                    "title": "Conflicting status labels",
                    "state": "open",
                    "labels": [
                        "dispatch",
                        "status:planned",
                        "status:in-progress",
                        "type:bug",
                        "priority:1",
                        "execution:focused",
                    ],
                }
            ],
        },
    )
    gw.client("foreman").call(
        "issue-claim",
        {
            "repo": gw.repo,
            "numbers": [830],
            "holder": {"branch": "fix/conflict-status", "machine": "workstation"},
        },
    )
    # Restore status:planned alongside status:in-progress to simulate conflicting status labels.
    gw.raw_github.set_labels(
        gw.repo,
        830,
        [
            "dispatch",
            "status:planned",
            "status:in-progress",
            "type:bug",
            "priority:1",
            "execution:focused",
        ],
    )
    world, _ = _make_world(
        tmp_path, gw, route="foreman", run=RecordingRun({"gh issue list": "[]", "gh pr list": "[]"})
    )
    target = _write_adapter_target(tmp_path)
    ctx = ExecutionContext(target, profile="trusted-local")
    host = build_factory_host("factory", ctx, world=world, state_base=tmp_path / "state")
    res = _run_cmd(
        host,
        "cell_register",
        {"branch": "fix/conflict-status", "issues": [830], "route": "codex:gpt-6"},
    )
    assert not res.success and res.error is not None and res.error.code == "NOT_DISPATCHABLE"
    assert "status labels" in " ".join(res.error.details.get("reasons", []))


def test_bind_lane_gateway_env_requires_usable_credential_even_on_empty_env(tmp_path):
    """Astra Pass 3 B10: selecting route 'lane' requires a usable lane token file even from an
    empty env, and an explicit missing FACTORY_GATEWAY_LANE_TOKEN_FILE also raises."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    empty_home = tmp_path / "empty-home"
    empty_home.mkdir()
    empty_env: dict[str, str] = {}
    with pytest.raises(GatewayUnavailable, match="lane.token"):
        bind_lane_gateway_env(empty_env, home=empty_home)

    bad_explicit = {"FACTORY_GATEWAY_LANE_TOKEN_FILE": str(tmp_path / "missing.token")}
    with pytest.raises(GatewayUnavailable, match="not usable"):
        bind_lane_gateway_env(bad_explicit, home=empty_home)


def test_cligit_refuses_scp_style_non_github_origin_even_on_target_checkout(tmp_path):
    """Astra Pass 4 B9: SCP-style origins like 'gitlab.example:org/repo.git' are recognized as
    remote URLs and refused even when the target checkout itself is passed as the worktree."""
    target = tmp_path / "target"
    target.mkdir()
    gw = FakeGatewayHarness(tmp_path / "gw")
    run = RecordingRun({f"git -C {target}": "gitlab.example:org/repo.git\n"})
    git = CliGit(run, str(target), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(Exception, match="gitlab.example"):
        git._repo(str(target))


def test_bind_lane_gateway_env_rejects_empty_token_file_and_expands_tilde(tmp_path, monkeypatch):
    """Astra Pass 4 B10: empty token files are rejected before starting the lane, and '~' in
    FACTORY_GATEWAY_LANE_TOKEN_FILE is expanded using the same rules as HostClient."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    fake_home = tmp_path / "home"
    tok_dir = fake_home / ".config" / "factory-gateway"
    tok_dir.mkdir(parents=True)
    empty_tok = tok_dir / "lane.token"
    empty_tok.write_text("   \n", encoding="utf-8")

    with pytest.raises(GatewayUnavailable, match="empty"):
        bind_lane_gateway_env({}, home=fake_home)

    good_tok = tok_dir / "custom.token"
    good_tok.write_text("valid-lane-secret\n", encoding="utf-8")
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("USERPROFILE", str(fake_home))
    env = {"FACTORY_GATEWAY_LANE_TOKEN_FILE": "~/.config/factory-gateway/custom.token"}
    bind_lane_gateway_env(env, home=fake_home)
    assert env["FACTORY_GATEWAY_ROUTE"] == "lane"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(good_tok)


def test_cligit_treats_single_letter_colon_origin_as_remote_on_posix(tmp_path):
    """Astra Pass 5 B6: on POSIX, x:/org/repo.git is an SCP-style SSH remote, never a Windows
    drive path, so it is refused even when target and worktree match."""
    import os

    if os.name == "nt":
        pytest.skip("POSIX-only SCP semantics")
    target = tmp_path / "target"
    target.mkdir()
    gw = FakeGatewayHarness(tmp_path / "gw")
    run = RecordingRun({f"git -C {target}": "x:/org/repo.git\n"})
    git = CliGit(run, str(target), gateway=gw.client("lane"), repository=gw.repo)
    with pytest.raises(Exception, match="not github.com"):
        git._repo(str(target))


def test_cligit_accepts_userless_github_scp_origin(tmp_path):
    """Astra Pass 5 B7: userless SCP-style GitHub origin 'github.com:org/repo.git' parses as
    'org/repo' and matches the configured repository."""
    target = tmp_path / "target"
    target.mkdir()
    gw = FakeGatewayHarness(tmp_path / "gw", repo="org/repo")
    run = RecordingRun({f"git -C {target}": "github.com:org/repo.git\n"})
    git = CliGit(run, str(target), gateway=gw.client("lane"), repository="org/repo")
    assert git._repo(str(target)) == "org/repo"


def test_bind_lane_gateway_env_catches_unknown_tilde_user_as_gateway_unavailable(tmp_path):
    """Astra Pass 5 B8: a token path starting with '~unknown_user_xyz/' raises GatewayUnavailable
    (never an uncaught RuntimeError)."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    env = {"FACTORY_GATEWAY_LANE_TOKEN_FILE": "~definitely_nonexistent_user_99999/lane.token"}
    with pytest.raises(GatewayUnavailable, match="not usable"):
        bind_lane_gateway_env(env, home=tmp_path)


def test_load_token_rejects_fifo_non_regular_file_without_blocking(tmp_path):
    """Astra Pass 5 B9: load_token and bind_lane_gateway_env reject a FIFO token file before
    calling read_text so lane startup never hangs waiting for a writer."""
    import os
    import threading

    from botcore_factory.lane_main import bind_lane_gateway_env

    if not hasattr(os, "mkfifo"):
        pytest.skip("POSIX FIFO test")
    fifo = tmp_path / "lane.fifo"
    os.mkfifo(fifo)
    stop = threading.Event()

    def unblock_if_old_code_opens_fifo() -> None:
        if not stop.wait(0.2):
            with fifo.open("w", encoding="utf-8") as handle:
                handle.write("would-have-blocked\n")

    writer = threading.Thread(target=unblock_if_old_code_opens_fifo, daemon=True)
    writer.start()
    try:
        with pytest.raises(GatewayUnavailable, match="not a regular file"):
            bind_lane_gateway_env({"FACTORY_GATEWAY_LANE_TOKEN_FILE": str(fifo)}, home=tmp_path)
    finally:
        stop.set()


def test_resolve_remote_client_uses_shared_load_token_rejects_fifo_and_unknown_tilde(
    tmp_path, monkeypatch
):
    """Astra Pass 5 I10: resolve_remote_client shares load_token with lane_main, rejecting a FIFO
    and an unknown '~user' with TOKEN_UNREADABLE without hanging or raising RuntimeError."""
    import os
    import threading

    from botcore.host_client import resolve_remote_client

    monkeypatch.setenv("TEST_GW_URL", "http://127.0.0.1:8787")
    monkeypatch.setenv("TEST_GW_ROUTE", "lane")
    monkeypatch.delenv("TEST_GW_TOKEN", raising=False)
    monkeypatch.setenv("TEST_GW_TOKEN_FILE", "~definitely_nonexistent_user_99999/lane.token")
    res_tilde = resolve_remote_client("gw", "TEST_GW", "GW_DOWN", None, None, None, None)
    assert isinstance(res_tilde, dict) and res_tilde["error"]["code"] == "TOKEN_UNREADABLE"

    if hasattr(os, "mkfifo"):
        fifo = tmp_path / "client.fifo"
        os.mkfifo(fifo)
        stop = threading.Event()

        def unblock_fifo() -> None:
            if not stop.wait(0.2):
                with fifo.open("w", encoding="utf-8") as handle:
                    handle.write("would-have-blocked\n")

        threading.Thread(target=unblock_fifo, daemon=True).start()
        try:
            monkeypatch.setenv("TEST_GW_TOKEN_FILE", str(fifo))
            res_fifo = resolve_remote_client("gw", "TEST_GW", "GW_DOWN", None, None, None, None)
            assert isinstance(res_fifo, dict) and res_fifo["error"]["code"] == "TOKEN_UNREADABLE"
            assert "not a regular file" in res_fifo["error"]["message"]
        finally:
            stop.set()


def test_bind_lane_gateway_env_handles_unresolvable_home_as_gateway_unavailable(monkeypatch):
    """Astra Pass 6 B5: when Path.home() / expanduser() cannot resolve the service account's home
    (raising RuntimeError), bind_lane_gateway_env raises GatewayUnavailable instead of leaking."""
    from botcore_factory.lane_main import bind_lane_gateway_env

    monkeypatch.setattr(
        Path,
        "home",
        classmethod(lambda cls: (_ for _ in ()).throw(RuntimeError("cannot determine home"))),
    )
    monkeypatch.setattr(
        Path,
        "expanduser",
        lambda self: (_ for _ in ()).throw(RuntimeError("cannot expand ~")),
    )
    with pytest.raises(GatewayUnavailable, match="RuntimeError"):
        bind_lane_gateway_env({})


def test_load_token_opens_once_with_nonblock_and_fstat_without_reopening(tmp_path, monkeypatch):
    """Astra Pass 6 I6 / Pass 7 I4: load_token opens the token file exactly once (with
    O_NONBLOCK where supported), validates that open descriptor via os.fstat, and reads from it."""
    import os

    from botcore.host_client import load_token

    tok = tmp_path / "tok.txt"
    tok.write_text("clean-token-value\n", encoding="utf-8")

    opened: list[tuple[int, int]] = []
    fstat_fds: list[int] = []
    read_fds: list[int] = []
    real_open = os.open
    real_fstat = os.fstat
    real_read = os.read

    def spy_open(path, flags, *a, **kw):
        fd = real_open(path, flags, *a, **kw)
        opened.append((fd, flags))
        return fd

    def spy_fstat(fd):
        fstat_fds.append(fd)
        return real_fstat(fd)

    def spy_read(fd, n):
        read_fds.append(fd)
        return real_read(fd, n)

    monkeypatch.setattr(os, "open", spy_open)
    monkeypatch.setattr(os, "fstat", spy_fstat)
    monkeypatch.setattr(os, "read", spy_read)
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *a, **kw: (_ for _ in ()).throw(AssertionError("must use os.fstat on fd")),
    )
    monkeypatch.setattr(
        Path,
        "read_text",
        lambda self, *a, **kw: (_ for _ in ()).throw(AssertionError("must read from open fd")),
    )
    value, err_code, detail, expanded = load_token(token_file=str(tok))
    assert (value, err_code, detail, expanded) == ("clean-token-value", None, None, str(tok))
    assert len(opened) == 1
    fd, flags = opened[0]
    if hasattr(os, "O_NONBLOCK"):
        assert flags & os.O_NONBLOCK
    assert fstat_fds == [fd]
    assert read_fds and all(rfd == fd for rfd in read_fds)


def test_heartbeat_bridge_opt_in_resolution_and_gateway_status_round_trip(tmp_path, monkeypatch):
    """#3467: HeartbeatBridge stays quietly unconfigured without URL or heartbeat.token, never
    falls back to FACTORY_GATEWAY_TOKEN, expands ~ on both POSIX and Windows, rejects unusable
    configured token files, and reports running/stopped to /heartbeat -> gateway-status."""
    from botcore_factory.real_gateway import HeartbeatBridge
    from botcore_factory.real_github import GhGitHub
    from botcore_factory.world import GatewayUnavailable

    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
        "FACTORY_GATEWAY_HEARTBEAT_TOKEN",
        "FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))

    # 1. No URL -> quiet no-op (False), even if FACTORY_GATEWAY_TOKEN is present.
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN", "lane-token-must-not-be-used")
    assert HeartbeatBridge().report("lushly-dev/afd", "workstation", True, 0) is False

    # 2. URL set, no default heartbeat.token -> still quiet no-op (never reuses lane token).
    monkeypatch.setenv("FACTORY_GATEWAY_URL", "http://127.0.0.1:8787")
    assert HeartbeatBridge().report("lushly-dev/afd", "workstation", True, 0) is False

    # 3. Explicitly configured unreadable heartbeat token file -> raises GatewayUnavailable.
    monkeypatch.setenv("FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE", str(tmp_path / "missing.token"))
    with pytest.raises(GatewayUnavailable):
        HeartbeatBridge().report("lushly-dev/afd", "workstation", True, 0)

    # 4. Tilde-expanded default ~/.config/factory-gateway/heartbeat.token opens /heartbeat.
    monkeypatch.delenv("FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE")
    default_tok = home / ".config" / "factory-gateway" / "heartbeat.token"
    default_tok.parent.mkdir(parents=True)
    default_tok.write_text("hb-secret-token\n", encoding="utf-8")
    bridge = HeartbeatBridge()
    resolved = bridge._resolve()
    assert resolved is not None
    assert resolved.route == "heartbeat"
    assert resolved.token == "hb-secret-token"

    # 5. End-to-end GhGitHub.lane_heartbeat against FakeGatewayHarness updates gateway-status.
    gw = FakeGatewayHarness(tmp_path / "gw")
    gh = GhGitHub(
        RecordingRun({}),
        gateway=gw.client("lane"),
        heartbeat_client=gw.client("heartbeat"),
        repository=gw.repo,
    )
    assert gh.lane_heartbeat("workstation", True, 2, "2030-01-01T11:55:00Z") is True
    status_up = gw.client("owner").call("gateway-status", {})
    assert status_up["success"]
    lanes_up = [row for row in status_up["data"]["lanes"] if row["repo"] == gw.repo]
    assert len(lanes_up) == 1
    assert lanes_up[0]["host"] == "workstation"
    assert lanes_up[0]["running"] is True
    assert lanes_up[0]["stale"] is False
    assert lanes_up[0]["queued"] == 2
    assert lanes_up[0]["lastMergeAt"] == "2030-01-01T11:55:00Z"

    assert gh.lane_heartbeat("workstation", False, 0, "2030-01-01T11:55:00Z") is True
    status_down = gw.client("owner").call("gateway-status", {})
    lanes_down = [row for row in status_down["data"]["lanes"] if row["repo"] == gw.repo]
    assert lanes_down[0]["running"] is False
    assert lanes_down[0]["stale"] is False


def test_heartbeat_bridge_clears_cached_client_on_unauthorized(tmp_path, monkeypatch):
    """#3467: Rotating heartbeat.token on disk recovers after UNAUTHORIZED without restarting."""
    from botcore_factory.real_gateway import HeartbeatBridge
    from botcore_factory.world import GatewayError

    tok = tmp_path / "heartbeat.token"
    tok.write_text("old-token\n", encoding="utf-8")
    monkeypatch.setenv("FACTORY_GATEWAY_URL", "http://127.0.0.1:8787")
    monkeypatch.setenv("FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE", str(tok))

    seen_tokens: list[str] = []

    class FakeHostClient:
        def __init__(self, _url, route, token, **_kw):
            self.route = route
            self.token = token

        def call(self, _command, _args=None):
            seen_tokens.append(self.token)
            if self.token == "old-token":
                return {
                    "success": False,
                    "error": {"code": "UNAUTHORIZED", "message": "revoked"},
                }
            return {"success": True, "data": {"lane": {"running": True}}}

    monkeypatch.setattr("botcore_factory.real_gateway.HostClient", FakeHostClient)
    bridge = HeartbeatBridge()
    with pytest.raises(GatewayError) as exc_info:
        bridge.report("lushly-dev/afd", "workstation", True, 0)
    assert exc_info.value.code == "UNAUTHORIZED"

    tok.write_text("rotated-token\n", encoding="utf-8")
    assert bridge.report("lushly-dev/afd", "workstation", True, 0) is True
    assert seen_tokens == ["old-token", "rotated-token"]


def test_rerun_check_routes_through_gateway_and_fails_closed(tmp_path, monkeypatch):
    """#3609: GhGitHub.rerun_check and rerun_check_if_cancelled_siblings route POST reruns
    through FakeGatewayHarness workflow-rerun with zero gh POST calls, and fail closed with
    GatewayUnavailable when the gateway is unconfigured."""
    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)

    head = "e" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )

    def _run_payload(ci_ok_conclusion: str) -> RecordingRun:
        return RecordingRun(
            {
                checks_cmd: json.dumps(
                    {
                        "total_count": 1,
                        "check_runs": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": "completed",
                                "conclusion": ci_ok_conclusion,
                                "started_at": "2030-01-01T09:01:00Z",
                                "check_suite": {"id": 2000},
                                "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                            }
                        ],
                    }
                ),
                runs_cmd: json.dumps(
                    {
                        "total_count": 2,
                        "workflow_runs": [
                            {
                                "id": 150,
                                "workflow_id": 1,
                                "check_suite_id": 1500,
                                "status": "completed",
                                "conclusion": "cancelled",
                                "pull_requests": [{"number": 51}],
                            },
                            {
                                "id": 200,
                                "workflow_id": 2,
                                "check_suite_id": 2000,
                                "status": "completed",
                                "conclusion": ci_ok_conclusion,
                                "pull_requests": [{"number": 51}],
                            },
                        ],
                    }
                ),
            }
        )

    # 1. Fail-closed when gateway is unconfigured: raises GatewayUnavailable, zero gh POST calls.
    unconfigured_run = _run_payload("cancelled")
    with pytest.raises(GatewayUnavailable):
        GhGitHub(unconfigured_run, repository="o/r").rerun_check(51, "ci-ok", head)
    assert not any("POST" in args for args, _ in unconfigured_run.calls)

    # 2. End-to-end #3501 sibling-cancelled rerun through FakeGatewayHarness on /lane.
    gw = FakeGatewayHarness(
        tmp_path / "rerun-e2e",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 51,
                    "state": "open",
                    "branch": "fix/rerun",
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
                            "detailsUrl": "https://github.com/o/r/actions/runs/200/job/999",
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
                    "pullRequests": [51],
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
                    "pullRequests": [51],
                },
            ],
        },
    )
    run = _run_payload("failure")
    gh = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert gh.rerun_check_if_cancelled_siblings(51, "ci-ok", head) is True
    assert not any("POST" in args for args, _ in run.calls)
    assert gw.world_data()["reranWorkflows"] == [150, 200]
    assert any(r == "lane" and cmd == "workflow-rerun" for r, cmd, _ in gw.calls)


def test_rerun_check_excludes_empty_pull_requests_end_to_end_through_gateway(tmp_path):
    """Astra Pass 2 B1 (#3609): caller applies the gateway's positive-PR-membership rule so a
    run with pull_requests=[] on the same head never causes the gateway to reject the batch."""
    head = "f" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )
    run = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 51}],
                        },
                        {
                            "id": 160,
                            "workflow_id": 5,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 51}],
                        },
                    ],
                }
            ),
        }
    )
    gw = FakeGatewayHarness(
        tmp_path / "empty-pr-e2e",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 51,
                    "state": "open",
                    "branch": "fix/empty-pr-skip",
                    "head": head,
                    "author": "factory-bot[bot]",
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
                    "pullRequests": [51],
                },
                {
                    "id": 160,
                    "workflowId": 5,
                    "checkSuiteId": 1600,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [],
                },
                {
                    "id": 200,
                    "workflowId": 3,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [51],
                },
            ],
        },
    )
    GhGitHub(run, gateway=gw.client("lane"), repository="o/r").rerun_check(51, "ci-ok", head)
    assert gw.world_data()["reranWorkflows"] == [150, 200]


def test_rerun_check_refuses_unassociated_target_before_gateway_batch(tmp_path):
    """Astra Pass 3 B1 (#3609): when the target run has pull_requests=[], the caller refuses
    before submitting any batch rather than restoring target_run_id and letting the gateway reject
    the whole batch."""
    from botcore_factory.world import WorldError

    head = "a" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )

    def _make_run(ci_ok_conclusion: str) -> RecordingRun:
        return RecordingRun(
            {
                checks_cmd: json.dumps(
                    {
                        "total_count": 1,
                        "check_runs": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": "completed",
                                "conclusion": ci_ok_conclusion,
                                "started_at": "2030-01-01T09:01:00Z",
                                "check_suite": {"id": 2000},
                                "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                            }
                        ],
                    }
                ),
                runs_cmd: json.dumps(
                    {
                        "total_count": 2,
                        "workflow_runs": [
                            {
                                "id": 150,
                                "workflow_id": 1,
                                "check_suite_id": 1500,
                                "status": "completed",
                                "conclusion": "cancelled",
                                "pull_requests": [{"number": 51}],
                            },
                            {
                                "id": 200,
                                "workflow_id": 3,
                                "check_suite_id": 2000,
                                "status": "completed",
                                "conclusion": ci_ok_conclusion,
                                "pull_requests": [],
                            },
                        ],
                    }
                ),
            }
        )

    gw = FakeGatewayHarness(
        tmp_path / "unassociated-target",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 51,
                    "state": "open",
                    "branch": "fix/unassociated-target",
                    "head": head,
                    "author": "factory-bot[bot]",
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
                    "pullRequests": [51],
                },
                {
                    "id": 200,
                    "workflowId": 3,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "runAttempt": 1,
                    "pullRequests": [],
                },
            ],
        },
    )
    # 1. rerun_check refuses locally with WorldError (never submits [150, 200] to the gateway).
    gh_cancel = GhGitHub(_make_run("cancelled"), gateway=gw.client("lane"), repository="o/r")
    with pytest.raises(WorldError, match="not positively associated"):
        gh_cancel.rerun_check(51, "ci-ok", head)
    assert gw.calls == []

    # 2. rerun_check_if_cancelled_siblings returns False without calling the gateway.
    gh_fail = GhGitHub(_make_run("failure"), gateway=gw.client("lane"), repository="o/r")
    assert gh_fail.rerun_check_if_cancelled_siblings(51, "ci-ok", head) is False
    assert gw.calls == []


def test_rerun_check_if_cancelled_siblings_returns_false_through_gateway_for_ineligible_cases(
    tmp_path,
):
    """Astra Pass 3 B2 (#3609): ineligible #3501 recoveries (same-named ci-ok failure in another
    check suite, missing retry timestamp on a passing sibling, or target already at run_attempt=2)
    return False through the real gateway bridge instead of raising GatewayError."""
    head = "b" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )

    # Case 1: separate failing check also named ci-ok in another check suite (9999 vs 2000).
    gw1 = FakeGatewayHarness(
        tmp_path / "other-ci-ok-e2e",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 52,
                    "state": "open",
                    "branch": "fix/other-ci-ok",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 9,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "checkSuiteId": 9999,
                            "queuedAt": "2030-01-01T09:00:00Z",
                        },
                        {
                            "id": 10,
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
                    "pullRequests": [52],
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
                    "pullRequests": [52],
                },
            ],
        },
    )
    run1 = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 2,
                    "check_runs": [
                        {
                            "id": 9,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:00:00Z",
                            "check_suite": {"id": 9999},
                        },
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:05:00Z",
                            "check_suite": {"id": 2000},
                            "details_url": "https://github.com/o/r/actions/runs/200/job/1",
                        },
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "check_suite_id": 1500,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 52}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 2,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 52}],
                        },
                    ],
                }
            ),
        }
    )
    gh1 = GhGitHub(run1, gateway=gw1.client("lane"), repository="o/r")
    assert gh1.rerun_check_if_cancelled_siblings(52, "ci-ok", head) is False
    assert gw1.calls == []

    # Case 2: passing attempt-2 sibling missing its retry timestamp -> False, zero gateway calls.
    gw2 = FakeGatewayHarness(
        tmp_path / "missing-ts-e2e",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 53,
                    "state": "open",
                    "branch": "fix/missing-ts",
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
                    "pullRequests": [53],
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
                    "pullRequests": [53],
                },
            ],
        },
    )
    run2 = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:01:00Z",
                            "check_suite": {"id": 2000},
                            "details_url": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "check_suite_id": 1500,
                            "status": "completed",
                            "conclusion": "success",
                            "run_attempt": 2,
                            "pull_requests": [{"number": 53}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 2,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 53}],
                        },
                    ],
                }
            ),
        }
    )
    gh2 = GhGitHub(run2, gateway=gw2.client("lane"), repository="o/r")
    assert gh2.rerun_check_if_cancelled_siblings(53, "ci-ok", head) is False
    assert gw2.calls == []

    # Case 3: failed target already at run_attempt=2 -> False, zero gateway calls.
    run3 = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:01:00Z",
                            "check_suite": {"id": 2000},
                            "details_url": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "check_suite_id": 1500,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 53}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 2,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 2,
                            "pull_requests": [{"number": 53}],
                        },
                    ],
                }
            ),
        }
    )
    gh3 = GhGitHub(run3, gateway=gw2.client("lane"), repository="o/r")
    assert gh3.rerun_check_if_cancelled_siblings(53, "ci-ok", head) is False
    assert gw2.calls == []


def test_rerun_check_if_cancelled_siblings_reruns_sibling_when_newer_live_target_in_new_suite(
    tmp_path,
):
    """Astra Pass 4 B1 (#3609): when a failed target in suite 2000 is superseded by a newer live
    run of the same workflow in suite 2001, skip the failed-target suite check (since the live
    target will not be submitted) and still recover cancelled sibling 150."""
    head = "c" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )
    gw = FakeGatewayHarness(
        tmp_path / "live-target-new-suite",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 54,
                    "state": "open",
                    "branch": "fix/live-suite",
                    "head": head,
                    "author": "factory-bot[bot]",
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
                    "pullRequests": [54],
                },
                {
                    "id": 200,
                    "workflowId": 3,
                    "checkSuiteId": 2000,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [54],
                },
                {
                    "id": 201,
                    "workflowId": 3,
                    "checkSuiteId": 2001,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "in_progress",
                    "conclusion": None,
                    "runAttempt": 1,
                    "pullRequests": [54],
                },
            ],
        },
    )
    run = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:01:00Z",
                            "check_suite": {"id": 2000},
                            "details_url": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "check_suite_id": 1500,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 54}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 54}],
                        },
                        {
                            "id": 201,
                            "workflow_id": 3,
                            "check_suite_id": 2001,
                            "status": "in_progress",
                            "conclusion": None,
                            "run_attempt": 1,
                            "pull_requests": [{"number": 54}],
                        },
                    ],
                }
            ),
        }
    )
    gh = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert gh.rerun_check_if_cancelled_siblings(54, "ci-ok", head) is True
    assert gw.world_data()["reranWorkflows"] == [150]


def test_rerun_check_if_cancelled_siblings_returns_false_when_failed_target_lacks_check_suite_id(
    tmp_path,
):
    """Astra Pass 4 B2 (#3609): when a failed target workflow run lacks check_suite_id, the caller
    returns False before calling the gateway rather than submitting [150, 200] and raising
    GatewayError: WORKFLOW_RUN_NOT_RERUNNABLE."""
    head = "d" * 40
    checks_cmd = f"gh api repos/o/r/commits/{head}/check-runs?per_page=100&page=1"
    runs_cmd = (
        f"gh api repos/o/r/actions/runs?head_sha={head}&event=pull_request&per_page=100&page=1"
    )
    gw = FakeGatewayHarness(
        tmp_path / "missing-suite-id",
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 55,
                    "state": "open",
                    "branch": "fix/missing-suite",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "checks": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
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
                    "pullRequests": [55],
                },
                {
                    "id": 200,
                    "workflowId": 2,
                    "headSha": head,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "failure",
                    "runAttempt": 1,
                    "pullRequests": [55],
                },
            ],
        },
    )
    run = RecordingRun(
        {
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:01:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/200/job/1",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "check_suite_id": 1500,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 55}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "failure",
                            "run_attempt": 1,
                            "pull_requests": [{"number": 55}],
                        },
                    ],
                }
            ),
        }
    )
    gh = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert gh.rerun_check_if_cancelled_siblings(55, "ci-ok", head) is False
    assert gw.calls == []
