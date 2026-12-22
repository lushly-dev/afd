"""Tests for multi-part ``afd-findings`` review handoff and gateway comment posting (#4506).

Covers:
- Rendering a long-review fixture with #4510's ``scripts/findings-parts.mjs`` and checking it
  through ``run_body_check`` (body-only refuses; complete ordered parts pass; missing or edited
  parts refuse).
- ``review_parts`` parsing, ordering, size, and path-safety validation.
- Gateway ``pr-review-parts`` command on ``FakeGatewayHarness``: route allow-list, PR author &
  state enforcement, retained-scope protection, secret/marker/size/format validation, fresh posting,
  replacement (same count, grow, shrink, clear to 0), duplicate self-healing, partial-failure and
  lost-reply idempotent retries, preservation of non-part bot comments and foreign comments, and
  audit logging.
- Gateway ``ref-publish`` inbox parts (``part-1.md..part-N.md`` beside ``request.json``) and
  real ``CliGit`` / ``HandoffGitMixin`` inbox round-trip (including malformed/missing parts).
- ``lane-enqueue``, ``lane-handoff``, and ``lane_merge`` end-to-end: fast feedback, missing parts
  ejection before push, placeholder-open -> post parts -> final body edit before ``ci-ok`` /
  enqueue, retry after transient ``pr-review-parts`` failure, repair replacement, and real
  ``scripts/findings.mjs check-body`` verification of the fake gateway's PR body + bot comments.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from gateway_test_helper import FakeGatewayHarness
from test_lane import entry_of, prs, run_steps
from test_real_gateway import _init_repo_with_origin

from botcore_factory import handoff, handoff_intake, lane, queue
from botcore_factory.body_check import BODY_REFUSED, run_body_check
from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.github import GitHubUnavailable
from botcore_factory.real_run import make_runner
from botcore_factory.real_system import OsProcesses
from botcore_factory.real_world import CliGit, GhGitHub
from botcore_factory.review_parts import (
    MAX_REVIEW_PARTS,
    is_review_part_comment,
    parse_review_part,
    validate_part_file_paths,
    validate_review_parts,
)
from botcore_factory.runtime import Refusal

REPO_ROOT = Path(__file__).resolve().parents[5]
FINDINGS_SCRIPT = REPO_ROOT / "scripts" / "findings.mjs"
CHECK = ["node", "scripts/findings.mjs", "check-body", "--body-file", "{body_file}"]
BOT = "factory-bot[bot]"


def _node_bin() -> str:
    found = shutil.which("node")
    assert found, "node is required to run #4510 findings.mjs fixture checks"
    return found


def _render_4510_fixture(
    finding_count: int = 36,
    *,
    budget: int = 2_000,
    file_prefix: str = "scripts/file",
) -> tuple[str, list[str]]:
    """Render a genuine multi-part review body + ordered part texts using #4510's code."""
    js = """
import { renderParts } from "./scripts/findings-parts.mjs";
const count = Number(process.argv[1]);
const budget = Number(process.argv[2]);
const prefix = process.argv[3];
const tree = "a".repeat(40);
const findings = new Map();
for (let i = 1; i <= count; i++) {
  findings.set(String(i), {
    id: String(i), pass: 1, label: "improvement", class: "logic",
    file: `${prefix}-${i}.mjs`, lines: String(i),
    disposition: "valid", decision: "open", proof: null,
  });
}
const state = { passes: [{ pass: 1, reviewer: "Reviewer", effort: "high", tree }], findings };
const rendered = renderParts(state, budget);
if (rendered.reason) { console.error(rendered.reason); process.exit(1); }
const body = `## Summary\\n\\nLong review fixture.\\n\\n## Review\\n\\n${rendered.block}\\n`;
console.log(JSON.stringify({ body, parts: rendered.parts.map((p) => `${p}\\n`) }));
"""
    raw = subprocess.check_output(
        [
            _node_bin(),
            "--input-type=module",
            "-e",
            js,
            str(finding_count),
            str(budget),
            file_prefix,
        ],
        cwd=REPO_ROOT,
        text=True,
        encoding="utf-8",
    )
    data = json.loads(raw)
    return str(data["body"]), [str(p) for p in data["parts"]]


def _check_pr_with_4510_ci_ok(
    pr_body: str, pr_author: str, comments: list[dict[str, Any]]
) -> dict[str, Any]:
    """Run #4510's exact ``checkBodyParts(..., { comments: true })`` check on fake PR state."""
    js = """
import { readFileSync } from "node:fs";
import { checkBodyParts, authorParts } from "./scripts/findings-parts.mjs";
const input = JSON.parse(readFileSync(0, "utf8"));
const ghComments = input.comments.map((c, idx) => ({
  id: c.id ?? idx + 1,
  user: { login: c.author },
  body: c.body,
}));
const verdict = checkBodyParts(input.body, authorParts(ghComments, input.author), {
  comments: true,
});
console.log(JSON.stringify(verdict));
"""
    payload = json.dumps({"body": pr_body, "author": pr_author, "comments": comments})
    raw = subprocess.check_output(
        [_node_bin(), "--input-type=module", "-e", js],
        cwd=REPO_ROOT,
        input=payload.encode("utf-8"),
    ).decode("utf-8")
    return dict(json.loads(raw))


def _make_part(part: int, of: int, finding_ids: list[int] | None = None) -> str:
    header = json.dumps(
        {"format": "afd-findings-part", "version": 1, "part": part, "of": of},
        separators=(",", ":"),
    )
    lines = [
        json.dumps(
            {
                "id": str(fid),
                "pass": 1,
                "label": "improvement",
                "class": "logic",
                "file": f"scripts/f-{fid}.mjs",
                "lines": str(fid),
                "disposition": "valid",
                "decision": "open",
                "proof": None,
            },
            separators=(",", ":"),
        )
        for fid in (finding_ids or [part])
    ]
    return "\n".join(["```afd-findings-part", header, *lines, "```"]) + "\n"


def _make_single_body() -> str:
    header = json.dumps(
        {
            "format": "afd-findings",
            "version": 1,
            "passes": [{"pass": 1, "reviewer": "Reviewer", "effort": "high", "tree": "b" * 40}],
            "findings": 0,
            "missing_tests": 0,
        },
        separators=(",", ":"),
    )
    return f"## Summary\n\nShort review.\n\n## Review\n\n```afd-findings\n{header}\n```\n"


def _pr_fixture(
    *,
    number: int = 42,
    branch: str = "feat/long-review",
    head: str | None = None,
    author: str = BOT,
    state: str = "open",
    comments: list[dict[str, Any]] | None = None,
    queue_required: bool = True,
) -> dict[str, Any]:
    sha = head or hashlib.sha1(branch.encode()).hexdigest()
    return {
        "branches": {branch: sha},
        "pullRequests": [
            {
                "number": number,
                "branch": branch,
                "base": "main",
                "head": sha,
                "title": "feat: long review",
                "body": "Initial body",
                "state": state,
                "author": author,
                "closes": [],
                "comments": comments or [],
                "mergeQueue": {"required": queue_required, "queued": False},
            }
        ],
    }


# ── 1. Real #4510 fixture & run_body_check ───────────────────────────────────────────────────


def test_real_4510_fixture_body_only_refuses_and_ordered_parts_pass():
    body, parts = _render_4510_fixture(36, budget=2_000)
    assert len(parts) >= 3
    cmd = ["node", str(FINDINGS_SCRIPT), "check-body", "--body-file", "{body_file}"]
    node_path = (str(Path(_node_bin()).parent),)

    body_only = run_body_check(OsProcesses(), cmd, body, str(REPO_ROOT), node_path=node_path)
    assert body_only.returncode == BODY_REFUSED
    assert "--part-file" in body_only.stderr

    complete = run_body_check(
        OsProcesses(), cmd, body, str(REPO_ROOT), parts=parts, node_path=node_path
    )
    assert complete.returncode == 0, complete.stderr
    assert f"in {len(parts)} parts" in complete.stdout

    missing = run_body_check(
        OsProcesses(), cmd, body, str(REPO_ROOT), parts=parts[:-1], node_path=node_path
    )
    assert missing.returncode == BODY_REFUSED
    assert f"part {len(parts)} is not given" in missing.stderr

    tampered = [*parts[:-1], parts[-1].replace("scripts/file-", "scripts/edited-")]
    bad_digest = run_body_check(
        OsProcesses(), cmd, body, str(REPO_ROOT), parts=tampered, node_path=node_path
    )
    assert bad_digest.returncode == BODY_REFUSED
    assert "digest" in bad_digest.stderr


# ── 2. review_parts unit validation ──────────────────────────────────────────────────────────


def test_review_parts_validation_rules():
    p1, p2 = _make_part(1, 2, [1]), _make_part(2, 2, [2])
    assert validate_review_parts([]) is None
    assert validate_review_parts([p1, p2]) is None
    assert is_review_part_comment(p1) is True
    assert is_review_part_comment("Validated deadbeef. Flake note.") is False
    assert is_review_part_comment(f"Note above\n\n{p1}") is False

    assert "strict order" in (validate_review_parts([p2, p1]) or "")
    assert "of=2" in (validate_review_parts([p1]) or "")
    assert "outside" in (validate_review_parts([f"extra\n{p1}", p2]) or "")
    assert "unknown keys" in str(
        parse_review_part(
            '```afd-findings-part\n{"format":"afd-findings-part","version":1,"part":1,"of":1,"x":1}\n```\n'
        )
    )
    assert "at most" in (validate_review_parts([_make_part(1, 1)] * (MAX_REVIEW_PARTS + 1)) or "")
    assert validate_part_file_paths(["../escape.md"]) is not None
    assert validate_part_file_paths(["/abs/part-1.md"]) is not None
    assert validate_part_file_paths(["a.md", "a.md"]) is not None
    assert validate_part_file_paths([".factory/review-parts/part-1.md"]) is None


# ── 3. Gateway pr-review-parts (allow-list, author, replacement, retries) ────────────────────


def test_gateway_pr_review_parts_routes_and_author_guard(tmp_path: Path):
    assert "pr-review-parts" in ROUTES["lane"]
    assert "pr-review-parts" in ROUTES["owner"]
    for forbidden in ("cell", "session", "foreman", "heartbeat"):
        assert "pr-review-parts" not in ROUTES[forbidden]

    # Foreign-authored PR is refused with NOT_GATEWAY_PR and zero writes.
    harness = FakeGatewayHarness(tmp_path / "foreign", fixture=_pr_fixture(author="someone-else"))
    parts = [_make_part(1, 2, [1]), _make_part(2, 2, [2])]
    res = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts}
    )
    assert not res["success"] and res["error"]["code"] == "NOT_GATEWAY_PR"
    assert harness.raw_github.comments(harness.repo, 42) == []

    # Closed PR is refused with PR_CLOSED.
    closed = FakeGatewayHarness(tmp_path / "closed", fixture=_pr_fixture(state="closed"))
    res_closed = closed.call(
        "lane", "pr-review-parts", {"repo": closed.repo, "number": 42, "parts": parts}
    )
    assert not res_closed["success"] and res_closed["error"]["code"] == "PR_CLOSED"


def test_gateway_pr_review_parts_refuses_missing_or_secret_before_writing(tmp_path: Path):
    harness = FakeGatewayHarness(tmp_path, fixture=_pr_fixture())
    p1, p2 = _make_part(1, 2, [1]), _make_part(2, 2, [2])

    # Missing part 2 (of=2, only 1 part passed).
    missing = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": [p1]}
    )
    assert not missing["success"] and missing["error"]["code"] == "VALIDATION_ERROR"

    # Out of order.
    reordered = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": [p2, p1]}
    )
    assert not reordered["success"] and reordered["error"]["code"] == "VALIDATION_ERROR"

    # Secret inside a part.
    secret_part = p1.replace("scripts/f-1.mjs", "ghp_" + "A" * 36)
    secret = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": [secret_part, p2]}
    )
    assert not secret["success"] and secret["error"]["code"] == "SECRET_IN_BODY"
    assert harness.raw_github.comments(harness.repo, 42) == []


def test_gateway_pr_review_parts_post_replace_shrink_clear_and_preserve_others(tmp_path: Path):
    body_v1, parts_v1 = _render_4510_fixture(36, budget=2_000, file_prefix="scripts/v1")
    body_v2, parts_v2 = _render_4510_fixture(18, budget=2_000, file_prefix="scripts/v2")
    assert len(parts_v1) > len(parts_v2) >= 2

    existing_comments = [
        {"id": 10, "author": BOT, "body": "Validated deadbeef. Flake note."},
        {"id": 11, "author": "outsider", "body": _make_part(1, 1, [999])},
    ]
    harness = FakeGatewayHarness(tmp_path, fixture=_pr_fixture(comments=existing_comments))

    # 1. Initial post of v1 parts.
    r1 = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts_v1}
    )
    assert (
        r1["success"] and r1["data"]["created"] == len(parts_v1) and r1["data"]["changed"] is True
    )
    comments = harness.raw_github.comments(harness.repo, 42)
    assert _check_pr_with_4510_ci_ok(body_v1, BOT, comments)["ok"] is True

    # 2. Idempotent repeat spends zero writes.
    writes_before = len(harness.state.get("writes", []))
    r1_again = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts_v1}
    )
    assert r1_again["success"] and r1_again["data"]["changed"] is False
    assert len(harness.state.get("writes", [])) == writes_before

    # 3. Replacement with fewer parts (v2): updates in place and deletes stale extras.
    r2 = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts_v2}
    )
    assert r2["success"]
    assert r2["data"]["updated"] == len(parts_v2)
    assert r2["data"]["deleted"] == len(parts_v1) - len(parts_v2)
    comments = harness.raw_github.comments(harness.repo, 42)
    assert _check_pr_with_4510_ci_ok(body_v2, BOT, comments)["ok"] is True

    # 4. Clear to 0 parts: removes all bot part comments, keeps flake + outsider comments intact.
    r3 = harness.call("lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": []})
    assert r3["success"] and r3["data"]["deleted"] == len(parts_v2)
    remaining = harness.raw_github.comments(harness.repo, 42)
    assert [(c["id"], c["author"]) for c in remaining] == [(10, BOT), (11, "outsider")]

    # Audit lists pr-review-parts under pr#42.
    audit = harness.call("owner", "gateway-audit", {"repo": harness.repo})
    assert any(
        row["command"] == "pr-review-parts" and "pr#42" in row["targets"]
        for row in audit["data"]["entries"]
    )


def test_gateway_pr_review_parts_partial_failure_and_lost_reply_retry_converges(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    body, parts = _render_4510_fixture(36, budget=2_000)
    assert len(parts) >= 3
    harness = FakeGatewayHarness(tmp_path, fixture=_pr_fixture())

    # Inject a lost reply AFTER part 2 is actually written to GitHub.
    real_add = harness.raw_github.add_comment
    seen = 0

    def flaky_add(repo: str, number: int, text: str) -> dict[str, Any]:
        nonlocal seen
        seen += 1
        created = real_add(repo, number, text)
        if seen == 2:
            raise GitHubUnavailable("connection reset after write", sent=True)
        return created

    monkeypatch.setattr(harness.raw_github, "add_comment", flaky_add)
    first = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts}
    )
    assert not first["success"] and first["error"]["code"] == "GITHUB_UNAVAILABLE"
    assert len(harness.raw_github.comments(harness.repo, 42)) == 2

    # Retry converges cleanly with zero duplicates!
    monkeypatch.setattr(harness.raw_github, "add_comment", real_add)
    second = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": parts}
    )
    assert second["success"]
    assert second["data"]["created"] == len(parts) - 2
    assert second["data"]["updated"] == 0
    assert second["data"]["deleted"] == 0
    final_comments = harness.raw_github.comments(harness.repo, 42)
    assert len(final_comments) == len(parts)
    assert _check_pr_with_4510_ci_ok(body, BOT, final_comments)["ok"] is True


# ── 4. Gateway ref-publish & CliGit inbox transport ──────────────────────────────────────────


def test_inbox_ref_publish_and_cligit_round_trip_with_parts(tmp_path: Path):
    origin, repo, base = _init_repo_with_origin(tmp_path)
    harness = FakeGatewayHarness(tmp_path, origin=origin, fixture={"branches": {"main": base}})
    body, parts = _render_4510_fixture(36, budget=2_000)
    assert len(parts) >= 3

    git = CliGit(
        make_runner(str(repo)), str(repo), gateway=harness.client("cell"), repository=harness.repo
    )
    req_id = "feat-parts-20300101-deadbeef"
    payload = {
        "id": req_id,
        "branch": "feat/parts",
        "head": base,
        "machine": "remote-1",
        "title": "feat: parts",
        "bodyFile": ".factory/pr-body.md",
        "body": body,
        "partFiles": [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts) + 1)],
        "reviewPartsCount": len(parts),
    }

    # Missing part refused by gateway ref-publish.
    bad = harness.call(
        "cell",
        "ref-publish",
        {
            "repo": harness.repo,
            "ref": f"refs/factory/inbox/{req_id}",
            "files": {
                "request.json": json.dumps(payload),
                "part-1.md": parts[0],
            },
            "message": "incomplete parts",
        },
    )
    assert not bad["success"] and bad["error"]["code"] == "VALIDATION_ERROR"

    # Complete ordered parts round-trip cleanly through CliGit -> gateway ref-publish -> git fetch.
    git.push_handoff_inbox(str(repo), req_id, "feat/parts", base, payload, body_parts=parts)
    inbox = git.handoff_inbox()
    assert len(inbox) == 1
    assert inbox[0]["id"] == req_id
    assert inbox[0]["bodyParts"] == parts

    # Missing part file in an inbox ref is flagged malformed on read (fail-closed).
    run = make_runner(str(origin))
    blob = run(["git", "hash-object", "-w", "--stdin"], stdin=json.dumps(payload)).strip()
    tree = run(["git", "mktree"], stdin=f"100644 blob {blob}\trequest.json\n").strip()
    bad_commit = run(
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.org",
            "commit-tree",
            tree,
            "-m",
            "bad inbox",
        ]
    ).strip()
    run(["git", "update-ref", "refs/factory/inbox/bad-missing", bad_commit])
    inbox_after = git.handoff_inbox()
    malformed = next(item for item in inbox_after if item["id"] == "bad-missing")
    assert "_malformed" in malformed and "incomplete review parts" in malformed["_malformed"]


# ── 5. End-to-end lane-enqueue, lane-handoff & lane_merge with fake gateway ──────────────────


def test_enqueue_and_lane_merge_validate_missing_parts_and_post_before_enqueue(make_run):
    body, parts = _render_4510_fixture(36, budget=2_000)
    part_paths = [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts) + 1)]
    files = {".factory/pr-body.md": body, **dict(zip(part_paths, parts, strict=True))}

    run = make_run("running")
    run.change_world(worktrees={"wt/parser": {"files": files}})
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": CHECK})

    # Missing part file on disk refused at lane-enqueue.
    with pytest.raises(Refusal) as missing_file:
        queue.enqueue(
            factory,
            "wt/parser",
            "Long review",
            ".factory/pr-body.md",
            part_files=[*part_paths, ".factory/review-parts/part-99.md"],
        )
    assert missing_file.value.code == "BODY_INVALID"

    # Missing part from set refused at lane-enqueue.
    with pytest.raises(Refusal) as missing_part:
        queue.enqueue(
            factory, "wt/parser", "Long review", ".factory/pr-body.md", part_files=part_paths[:-1]
        )
    assert missing_part.value.code == "BODY_INVALID"

    # Complete ordered part files accepted and recorded in bodyChecks.
    queued = queue.enqueue(
        factory, "wt/parser", "Long review", ".factory/pr-body.md", part_files=part_paths
    )
    assert queued["state"] == "queued"
    assert run.world_data()["bodyChecks"][-1]["parts"] == parts

    # Missing part file at merge time ejects body-invalid BEFORE push.
    run2 = make_run("running")
    with run2.store.update("attach part files") as state:
        state["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        state["queue"][0]["partFiles"] = part_paths
    run2.change_world(
        worktrees={
            "wt/export-csv": {"files": {".factory/pr-body.md": body, part_paths[0]: parts[0]}}
        }
    )
    run_steps(run2, body_check=CHECK)
    actions = run_steps(run2, body_check=CHECK)
    assert "ejected feat/export-csv (body-invalid)" in actions
    assert "feat/export-csv" not in run2.world_data().get("pushed", {})


def test_remote_handoff_posts_parts_retries_and_replaces_on_repair(make_run):
    body_v1, parts_v1 = _render_4510_fixture(36, budget=2_000, file_prefix="scripts/v1")
    body_v2, parts_v2 = _render_4510_fixture(18, budget=2_000, file_prefix="scripts/v2")
    paths_v1 = [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts_v1) + 1)]
    paths_v2 = [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts_v2) + 1)]

    run = make_run("running")
    run.change_world(
        thisMachine="remote-mac",
        handoffStatus={
            "laneHost": "workstation",
            "running": True,
            "paused": False,
            "queue": [],
            "cells": [
                {
                    "branch": "fix/parser-empty-input",
                    "issues": [101],
                    "state": "working",
                    "machine": "remote-mac",
                }
            ],
            "events": [],
        },
        worktrees={
            "wt/parser": {
                "files": {
                    ".factory/pr-body.md": body_v1,
                    **dict(zip(paths_v1, parts_v1, strict=True)),
                }
            }
        },
    )
    remote_factory = run.factory()
    remote_factory.config = remote_factory.config.model_copy(update={"body_check": CHECK})
    sent = handoff.lane_handoff(
        remote_factory,
        "wt/parser",
        "feat: long review",
        ".factory/pr-body.md",
        part_files=paths_v1,
    )
    assert sent["handedOff"] is True
    assert run.world_data()["handoffInbox"][sent["requestId"]]["bodyParts"] == parts_v1

    # Switch to lane host, ingest handoff, fail prReviewParts once transiently, resume & land.
    run.change_world(
        thisMachine="workstation",
        outcomes={"prReviewParts": {"600": "fail: HTTP 503 gateway unavailable"}},
    )
    with run.store.update("clear front queue entry so remote handoff runs first") as state:
        state["queue"] = []
        cell = next(c for c in state["cells"] if c["branch"] == "fix/parser-empty-input")
        cell["machine"] = "remote-mac"
        cell["state"] = "working"

    # Step 1: ingest + start validation; Step 2: finish validation + push + open + fail parts sync.
    run_steps(run, 2, body_check=CHECK)
    assert run.state()["lane"]["paused"] is True
    assert "Syncing review parts on PR 600" in run.state()["lane"]["pauseReason"]
    # Placeholder body opened, final body not yet published, entry still validated (not merged).
    assert "Opening pull request" in prs(run)["600"]["body"]
    assert entry_of(run, "fix/parser-empty-input")["state"] == "validated"

    # Clear failure, resume: retry posts all parts, publishes final body, passes ci-ok, merges!
    run.change_world(outcomes={"prReviewParts": {"600": "ok"}})
    with run.store.update("resume lane") as state:
        state["lane"]["paused"] = False
        state["lane"].pop("pauseReason", None)

    actions = run_steps(run, body_check=CHECK)
    assert f"synced {len(parts_v1)} review part(s) on PR 600" in actions
    pr_state = prs(run)["600"]
    assert pr_state["body"].startswith(body_v1.strip())
    assert _check_pr_with_4510_ci_ok(pr_state["body"], "bot", pr_state["comments"])["ok"] is True

    # Simulate repair ejection (past grace) & replacement with fewer parts (v2), then land.
    run.change_world(
        now="2030-01-01T12:10:00Z", outcomes={"checks": {"fix/parser-empty-input": "failure"}}
    )
    eject_actions = run_steps(run, body_check=CHECK)
    assert "ejected fix/parser-empty-input (ci-failed)" in eject_actions

    # Repair attempt with v2 parts (shrinks part count on the same open PR 600).
    run.change_world(
        thisMachine="remote-mac",
        outcomes={"checks": {"fix/parser-empty-input": "success"}},
        worktrees={
            "wt/parser": {
                "head": "c3d4e5f",
                "review": {"head": "c3d4e5f"},
                "files": {
                    ".factory/pr-body.md": body_v2,
                    **dict(zip(paths_v2, parts_v2, strict=True)),
                },
            }
        },
        reviews={
            "c3d4e5f": {
                "head": "c3d4e5f",
                "branch": "fix/parser-empty-input",
                "verdict": "pass",
                "lanes": [
                    {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"},
                    {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"},
                ],
            }
        },
    )
    remote_factory2 = run.factory()
    remote_factory2.config = remote_factory2.config.model_copy(update={"body_check": CHECK})
    handoff.lane_handoff(
        remote_factory2,
        "wt/parser",
        "feat: long review v2",
        ".factory/pr-body.md",
        part_files=paths_v2,
    )
    run.change_world(thisMachine="workstation")
    v2_actions = run_steps(run, 3, body_check=CHECK)
    pr_after_v2 = prs(run)["600"]
    assert len(pr_after_v2["comments"]) == len(parts_v2)
    assert (
        _check_pr_with_4510_ci_ok(pr_after_v2["body"], "bot", pr_after_v2["comments"])["ok"] is True
    )
    assert "merged fix/parser-empty-input (PR 600)" in v2_actions, (
        v2_actions,
        run.state()["lane"].get("pauseReason"),
    )


def test_repair_from_multipart_to_single_body_clears_old_part_comments(make_run):
    body_v1, parts_v1 = _render_4510_fixture(36, budget=2_000, file_prefix="scripts/v1")
    single_body = _make_single_body()
    paths_v1 = [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts_v1) + 1)]

    run = make_run("running")
    run.change_world(
        worktrees={
            "wt/export-csv": {
                "files": {
                    ".factory/pr-body.md": body_v1,
                    **dict(zip(paths_v1, parts_v1, strict=True)),
                }
            }
        }
    )
    with run.store.update("attach multipart review") as state:
        state["queue"] = state["queue"][:1]
        state["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        state["queue"][0]["partFiles"] = paths_v1
        cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = paths_v1

    run_steps(run, 2, body_check=CHECK)  # validate + open placeholder + post parts + final body
    assert len(prs(run)["600"]["comments"]) == len(parts_v1)

    # Eject on check failure (past body-edit grace), repair with shorter single-body review.
    run.change_world(
        now="2030-01-01T12:10:00Z", outcomes={"checks": {"feat/export-csv": "failure"}}
    )
    assert "ejected feat/export-csv (ci-failed)" in run_steps(run, body_check=CHECK)

    run.change_world(
        outcomes={"checks": {"feat/export-csv": "success"}},
        worktrees={
            "wt/export-csv": {
                "head": "e5f6a7b",
                "review": {"head": "e5f6a7b"},
                "files": {".factory/pr-body.md": single_body},
            }
        },
    )
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": CHECK})
    queue.enqueue(factory, "wt/export-csv", "feat: shorter review", ".factory/pr-body.md")
    repair_actions = run_steps(run, 3, body_check=CHECK)
    assert prs(run)["600"]["comments"] == [], (repair_actions, run.state()["queue"])
    assert prs(run)["600"]["body"].startswith(single_body.strip())


def test_gateway_pr_review_parts_self_heals_duplicates_and_respects_retained_scope(tmp_path: Path):
    p1, p2 = _make_part(1, 2, [1]), _make_part(2, 2, [2])
    dups = [
        {"id": 20, "author": BOT, "body": p1},
        {"id": 21, "author": BOT, "body": p1},
        {"id": 22, "author": BOT, "body": p2},
    ]
    fixture = _pr_fixture(comments=dups)
    fixture["pullRequests"].append(
        {
            "number": 43,
            "state": "open",
            "branch": "feat/unrelated",
            "base": "main",
            "head": "e" * 40,
            "title": "feat: unrelated",
            "body": "Body",
            "author": BOT,
            "mergeable": "MERGEABLE",
            "checks": [],
            "autoMerge": False,
            "closes": [],
            "comments": [],
        }
    )
    harness = FakeGatewayHarness(tmp_path / "dups", fixture=fixture)
    res = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": [p1, p2]}
    )
    assert res["success"]
    assert res["data"]["updated"] == 1 and res["data"]["deleted"] == 1
    assert [c["body"] for c in harness.raw_github.comments(harness.repo, 42)] == [p1, p2]

    # Seed a genuine retained-scope hold (with operation.hold) covering PR #42's branch/head.
    from contextlib import contextmanager

    from botcore_factory.gateway.retained_scope import Observation, prepare

    held_head = harness.raw_github.pull(harness.repo, 42)["head"]
    operation = {
        "hold": {
            "repo": harness.repo,
            "run": "26",
            "scope": "bounded-v1",
            "head": held_head,
            "proof": "pause-42",
            "resumes": None,
            "state": "scope-held",
            "at": "2030-01-01T11:00:00Z",
            "branch": "feat/long-review",
            "binding": {
                "branch": "feat/long-review",
                "thread": "worker-42",
                "worktree": "/synthetic/tree",
                "writer": "retired-writer",
                "machine": "desk-a",
                "claimMachine": "desk-a",
                "leaseUntil": "2030-01-02T00:00:00Z",
                "registeredAt": "2030-01-01T09:00:00Z",
                "plan": "synthetic",
                "issues": [999],
            },
            "claimUntil": "2030-01-02T00:00:00Z",
        },
        "claimIncarnation": "original-999",
        "generation": 1,
    }

    class _Authority:
        @contextmanager
        def exclusive(self, _proof: str):
            yield Observation(
                operation, True, "2030-01-01T11:00:05Z", "2030-01-01T11:02:00Z", None, False
            )

    prepare(harness.state, _Authority(), "pause-42")
    held = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": []}
    )
    assert not held["success"] and held["error"]["code"] == "SCOPE_PROTECTED"
    assert len(harness.raw_github.comments(harness.repo, 42)) == 2

    # Unrelated open bot PR remains writable under the valid hold.
    other = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 43, "parts": [p1, p2]}
    )
    assert other["success"] and other["data"]["created"] == 2
    assert len(harness.raw_github.comments(harness.repo, 43)) == 2


def test_real_gh_github_bridge_routes_pr_review_parts_to_fake_gateway(tmp_path: Path):
    body, parts = _render_4510_fixture(36, budget=2_000)
    harness = FakeGatewayHarness(tmp_path, fixture=_pr_fixture(number=77))

    def fake_run(args: list[str], stdin: str | None = None, check: bool = True) -> str:
        if args[:3] == ["gh", "pr", "list"]:
            return json.dumps(
                [{"number": 77, "title": "feat: long review", "isCrossRepository": False}]
            )
        raise AssertionError(f"Unexpected subprocess call: {args}")

    gh = GhGitHub(fake_run, gateway=harness.client("lane"), repository=harness.repo)
    assert gh.open_pr_number("feat/long-review", "main") == 77
    synced = gh.sync_pr_review_parts(77, parts)
    assert synced["created"] == len(parts) and synced["author"] == BOT
    gh.set_open_pr_body("feat/long-review", body, "main", title="feat: long review", closes=[])

    pull = harness.raw_github.pull(harness.repo, 77)
    assert pull is not None and pull["author"] == BOT
    comments = harness.raw_github.comments(harness.repo, 77)
    assert all(c["author"] == BOT for c in comments)
    assert _check_pr_with_4510_ci_ok(pull["body"], BOT, comments)["ok"] is True


def test_multipart_pr_opens_draft_with_fail_closed_placeholder_and_waits_for_post_edit_check(
    make_run, tmp_path: Path
):
    body, parts = _render_4510_fixture(36, budget=2_000)

    # 1. Lane opens multipart PR as draft with a fail-closed placeholder body (has ## Review,
    # no afd-findings block), pauses on transient part-sync failure while still draft, then
    # resumes, marks ready, tolerates a stale pre-edit failure during grace, and merges.
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)
    run = make_run(
        "running",
        worktrees={"wt/export-csv": {"files": files}},
        outcomes={"prReviewParts": {"600": "fail: transient 503"}},
    )
    with run.store.update("attach parts") as st:
        st["queue"] = st["queue"][:1]
        st["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        st["queue"][0]["partFiles"] = part_paths
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = part_paths

    run_steps(run, 2, body_check=CHECK)
    assert run.state()["lane"]["paused"] is True
    placeholder = prs(run)["600"]["body"]
    assert prs(run)["600"].get("draft") is True
    assert "## Review" in placeholder
    assert _check_pr_with_4510_ci_ok(placeholder, BOT, [])["ok"] is False
    assert prs(run)["600"].get("comments", []) == []

    # 2. Gateway pr-open draft=True prevents merge/enqueue until pr-open draft=False marks ready.
    fixture = {
        "now": "2030-01-01T10:00:00Z",
        "refs": {"refs/heads/feat/draft-parts": "c" * 40},
        "pullRequests": [],
        "allowedMergeMethods": ["squash"],
    }
    harness = FakeGatewayHarness(tmp_path / "gw-draft", fixture=fixture)
    opened = harness.call(
        "lane",
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/draft-parts",
            "title": "feat: draft parts",
            "body": placeholder,
            "closes": [],
            "draft": True,
        },
    )
    assert opened["success"] and opened["data"]["draft"] is True
    pr_num = opened["data"]["number"]
    assert harness.raw_github.pull(harness.repo, pr_num)["draft"] is True
    assert harness.call(
        "lane",
        "verification-record",
        {"repo": harness.repo, "head": "c" * 40, "result": "passed", "summary": "ok"},
    )["success"]
    blocked = harness.call(
        "lane", "pr-merge", {"repo": harness.repo, "number": pr_num, "head": "c" * 40}
    )
    assert not blocked["success"]
    synced = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": pr_num, "parts": parts}
    )
    assert synced["success"]
    finalized = harness.call(
        "lane",
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/draft-parts",
            "title": "feat: draft parts",
            "body": body,
            "closes": [],
            "draft": False,
        },
    )
    assert finalized["success"] and finalized["data"]["draft"] is False
    assert harness.raw_github.pull(harness.repo, pr_num)["draft"] is False

    # 3. Resume with part sync healthy and a stale "failure" before the edited ci-ok run passes.
    head = entry_of(run, "feat/export-csv")["validatedHead"]
    run.change_world(
        outcomes={
            "prReviewParts": {"600": "ok"},
            "checksByHead": {head: ["failure", "success"]},
        }
    )
    with run.store.update("resume") as st:
        st["lane"]["paused"] = False
        st["lane"].pop("pauseReason", None)
    run_steps(run, 1, body_check=CHECK)
    assert prs(run)["600"]["draft"] is False
    assert len(prs(run)["600"]["comments"]) == len(parts)
    assert entry_of(run, "feat/export-csv")["state"] == "merging"
    assert entry_of(run, "feat/export-csv")["bodyEditPending"] == "failure"

    # First check sees stale "failure" within grace -> stays merging instead of ejecting.
    run_steps(run, 1, body_check=CHECK)
    assert entry_of(run, "feat/export-csv")["state"] == "merging"
    # Second check sees "success" -> merges cleanly.
    run_steps(run, 1, body_check=CHECK)
    assert prs(run)["600"]["state"] == "MERGED"


def test_multipart_finalize_refuses_unconfirmed_pr_before_merging(make_run, monkeypatch):
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)
    run = make_run("running", worktrees={"wt/export-csv": {"files": files}})
    with run.store.update("attach parts") as st:
        st["queue"] = st["queue"][:1]
        st["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        st["queue"][0]["partFiles"] = part_paths
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = part_paths

    # Simulate finalization failing to confirm the opened PR number (both set_open_pr_body -> None
    # and open_pr(..., draft=False) -> mismatched PR number).
    from botcore_factory.fixture_parts import FixtureGitHub

    orig_open_pr = FixtureGitHub.open_pr
    open_calls = {"count": 0}

    def bad_open_pr(self, *args, **kwargs):
        open_calls["count"] += 1
        num = orig_open_pr(self, *args, **kwargs)
        if open_calls["count"] >= 2:
            return num + 999
        return num

    monkeypatch.setattr(FixtureGitHub, "open_pr", bad_open_pr)
    monkeypatch.setattr(FixtureGitHub, "set_open_pr_body", lambda self, *a, **kw: None)

    run_steps(run, 2, body_check=CHECK)
    assert run.state()["lane"]["paused"] is True
    assert entry_of(run, "feat/export-csv")["state"] != "merging"


def test_pr_review_parts_preserves_bot_authored_fenced_example_comment(tmp_path: Path):
    p1, p2 = _make_part(1, 2, [1]), _make_part(2, 2, [2])
    example_comment = "Example format:\n\n```afd-findings-part\nnot valid json prose\n```"
    unclosed_comment = '```afd-findings-part\n{"v": 1, "part": 1, "total": 2}\n'
    fenced_no_header = '```afd-findings-part\n{"id":"1"}\n```'
    assert is_review_part_comment(p1) is True
    assert is_review_part_comment(example_comment) is False
    assert is_review_part_comment(unclosed_comment) is False
    assert is_review_part_comment(fenced_no_header) is False

    existing = [
        {"id": 10, "author": BOT, "body": example_comment},
        {"id": 11, "author": BOT, "body": unclosed_comment},
        {"id": 12, "author": BOT, "body": fenced_no_header},
        {"id": 13, "author": BOT, "body": p1},
        {"id": 14, "author": BOT, "body": p2},
    ]
    harness = FakeGatewayHarness(tmp_path / "examples", fixture=_pr_fixture(comments=existing))
    cleared = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": []}
    )
    assert cleared["success"] and cleared["data"]["deleted"] == 2
    remaining = [c["id"] for c in harness.raw_github.comments(harness.repo, 42)]
    assert remaining == [10, 11, 12]


def test_gateway_refuses_json_escaped_secret_and_reserved_marker_in_review_parts(tmp_path: Path):
    # JSON-escaped ghp_ token and JSON-escaped gateway reserved marker inside finding summary.
    hdr = '{"format":"afd-findings-part","version":1,"part":1,"of":1}'
    escaped_secret_part = (
        f'```afd-findings-part\n{hdr}\n{{"id":"1","summary":"\\u0067hp_' + "A" * 36 + '"}\n```\n'
    )
    escaped_marker_part = (
        f"```afd-findings-part\n{hdr}\n"
        '{"id":"1","summary":"\\u003c!-- factory-gateway:dedupe evil --\\u003e"}\n'
        "```\n"
    )
    harness = FakeGatewayHarness(tmp_path / "decoded", fixture=_pr_fixture())
    for bad_part, expected_code in (
        (escaped_secret_part, "SECRET_IN_BODY"),
        (escaped_marker_part, "RESERVED_MARKER"),
    ):
        pr_res = harness.call(
            "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": [bad_part]}
        )
        assert not pr_res["success"] and pr_res["error"]["code"] == expected_code
        assert harness.raw_github.comments(harness.repo, 42) == []

        req = json.dumps(
            {
                "id": "r-esc",
                "branch": "feat/long-review",
                "head": "a" * 40,
                "machine": "workstation",
                "reviewPartsCount": 1,
            }
        )
        ref_res = harness.call(
            "cell",
            "ref-publish",
            {
                "repo": harness.repo,
                "ref": "refs/factory/inbox/r-esc",
                "files": {"request.json": req, "part-1.md": bad_part},
                "message": "handoff",
            },
        )
        assert not ref_res["success"] and ref_res["error"]["code"] == expected_code
        assert harness.raw_github.ref(harness.repo, "refs/factory/inbox/r-esc") is None


def test_inbox_rejects_inline_body_parts_in_request_json(tmp_path: Path):
    p1 = _make_part(1, 1, [1])
    harness = FakeGatewayHarness(tmp_path / "inline-gw")
    bad_req = json.dumps(
        {
            "id": "r-inline",
            "branch": "feat/long-review",
            "head": "a" * 40,
            "machine": "workstation",
            "bodyParts": [p1],
        }
    )
    gw_res = harness.call(
        "cell",
        "ref-publish",
        {
            "repo": harness.repo,
            "ref": "refs/factory/inbox/r-inline",
            "files": {"request.json": bad_req},
            "message": "handoff",
        },
    )
    assert not gw_res["success"] and gw_res["error"]["code"] == "VALIDATION_ERROR"

    # Even if a ref already exists on origin with inline bodyParts and zero part-*.md files,
    # CliGit.handoff_inbox refuses it as malformed instead of trusting bodyParts.
    git_dir = tmp_path / "inline-git"
    git_dir.mkdir()
    origin, repo, _head = _init_repo_with_origin(git_dir)
    run = make_runner(str(repo))
    git = CliGit(run, str(repo))
    blob = (
        subprocess.check_output(
            ["git", "hash-object", "-w", "--stdin"],
            cwd=origin,
            input=bad_req.encode("utf-8"),
        )
        .decode("utf-8")
        .strip()
    )
    tree = (
        subprocess.check_output(
            ["git", "mktree"],
            cwd=origin,
            input=f"100644 blob {blob}\trequest.json\n".encode(),
        )
        .decode("utf-8")
        .strip()
    )
    commit_env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Owner",
        "GIT_AUTHOR_EMAIL": "owner@example.org",
        "GIT_COMMITTER_NAME": "Owner",
        "GIT_COMMITTER_EMAIL": "owner@example.org",
    }
    commit = subprocess.check_output(
        ["git", "commit-tree", tree, "-m", "inline bodyParts"],
        cwd=origin,
        env=commit_env,
        text=True,
        encoding="utf-8",
    ).strip()
    subprocess.check_call(["git", "update-ref", "refs/factory/inbox/r-inline", commit], cwd=origin)

    items = git.handoff_inbox()
    assert len(items) == 1
    assert items[0]["id"] == "r-inline"
    assert "_malformed" in items[0]
    assert "inline bodyParts" in items[0]["_malformed"]
    assert "bodyParts" not in items[0]


def test_oversized_review_parts_payload_refused_before_transport(make_run, tmp_path: Path):
    # 14 parts x 58,000 bytes each passes per-part cap (65,000) and count cap (50)
    # but exceeds MAX_REVIEW_PARTS_PAYLOAD_BYTES (768 KiB) before hitting the 1 MiB host cap.
    count = 14
    filler = "x" * 58_000
    big_parts = [
        "```afd-findings-part\n"
        f'{{"format":"afd-findings-part","version":1,"part":{i},"of":{count}}}\n'
        f'{{"id":"{i}","summary":"{filler}"}}\n'
        "```\n"
        for i in range(1, count + 1)
    ]
    assert len(json.dumps(big_parts).encode("utf-8")) > 768 * 1024
    err = validate_review_parts(big_parts)
    assert err is not None and "gateway transport limit" in err

    # Gateway pr-review-parts also refuses it before any GitHub write.
    harness = FakeGatewayHarness(tmp_path / "oversized-gw", fixture=_pr_fixture())
    res = harness.call(
        "lane", "pr-review-parts", {"repo": harness.repo, "number": 42, "parts": big_parts}
    )
    assert not res["success"] and res["error"]["code"] == "VALIDATION_ERROR"

    # Fast lane-enqueue refuses BODY_INVALID before admitting or pushing.
    files = {".factory/pr-body.md": "## Summary\n\nToo large.\n"}
    part_paths = []
    for idx, part_text in enumerate(big_parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)
    run = make_run(
        "running",
        worktrees={
            "wt/export-csv": {"head": "a1b2c3d", "review": {"head": "a1b2c3d"}, "files": files}
        },
    )
    factory = run.factory()
    with pytest.raises(Refusal) as exc_info:
        queue.enqueue(
            factory,
            "wt/export-csv",
            "feat: oversized",
            ".factory/pr-body.md",
            part_files=part_paths,
        )
    assert exc_info.value.code == "BODY_INVALID"


def test_remote_multipart_repair_inherits_part_files_from_published_status_snapshot(make_run):
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)

    # Lane host builds a public status snapshot for a cell with bodyFile + partFiles.
    lane_run = make_run("running", thisMachine="workstation")
    with lane_run.store.update("record cell parts") as st:
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["state"] = "ejected"
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = part_paths
        cell["machine"] = "remote-mac"
    snap = handoff.build_status_snapshot(
        lane_run.factory(), lane_run.state(), "2030-01-01T10:00:00Z", lane_host="workstation"
    )
    pub_cell = next(c for c in snap["cells"] if c["branch"] == "feat/export-csv")
    assert pub_cell["partFiles"] == part_paths

    # Remote workstation runs lane_handoff omitting BOTH body_file and part_files.
    remote = make_run(
        "running",
        thisMachine="remote-mac",
        variables={"FACTORY_LANE_HOST": "workstation"},
        handoffStatus=snap,
        worktrees={
            "wt/export-csv": {"head": "f1e2d3c", "review": {"head": "f1e2d3c"}, "files": files}
        },
    )
    remote_factory = remote.factory()
    remote_factory.config = remote_factory.config.model_copy(update={"body_check": CHECK})
    out = handoff.lane_handoff(remote_factory, "wt/export-csv")
    assert out["handedOff"] is True
    inbox_item = remote.world_data()["handoffInbox"][out["requestId"]]
    assert inbox_item["partFiles"] == part_paths
    assert inbox_item["bodyParts"] == parts


def test_lane_handoff_reuses_checked_body_text_across_prequeue(make_run, monkeypatch):
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)

    snap = {
        "laneHost": "workstation",
        "running": True,
        "paused": False,
        "queue": [],
        "held": [],
        "cells": [
            {
                "branch": "feat/export-csv",
                "issues": [101],
                "state": "active",
                "machine": "remote-mac",
            }
        ],
        "events": [],
    }
    remote = make_run(
        "running",
        thisMachine="remote-mac",
        variables={"FACTORY_LANE_HOST": "workstation"},
        handoffStatus=snap,
        worktrees={
            "wt/export-csv": {"head": "f1e2d3c", "review": {"head": "f1e2d3c"}, "files": files}
        },
    )
    orig_prequeue = queue._prequeue

    def mutating_prequeue(factory, worktree):
        # Mutate the untracked body file during prequeue after _check_body already validated it.
        factory.world.git.store.data["worktrees"]["wt/export-csv"]["files"][
            ".factory/pr-body.md"
        ] = "## Summary\n\nMutated.\n"
        factory.world.git.store.save()
        return orig_prequeue(factory, worktree)

    monkeypatch.setattr(queue, "_prequeue", mutating_prequeue)
    remote_factory = remote.factory()
    remote_factory.config = remote_factory.config.model_copy(update={"body_check": CHECK})
    out = handoff.lane_handoff(
        remote_factory,
        "wt/export-csv",
        title="feat: atomic body",
        body_file=".factory/pr-body.md",
        part_files=part_paths,
    )
    assert out["handedOff"] is True
    inbox_item = remote.world_data()["handoffInbox"][out["requestId"]]
    assert inbox_item["body"] == body
    assert inbox_item["bodyParts"] == parts


def test_same_head_handoff_does_not_pair_prior_body_with_new_parts(make_run):
    run = make_run("running")
    p1, p2 = _make_part(1, 2, [1]), _make_part(2, 2, [2])
    st = run.state()
    waiting = st["queue"][0]
    waiting["bodyText"] = "## Summary\n\nOriginal single-body review.\n"
    waiting.pop("bodyParts", None)
    cell = next(c for c in st["cells"] if c["branch"] == waiting["branch"])
    cell["bodyText"] = waiting["bodyText"]
    cell.pop("bodyParts", None)

    req = {
        "id": "r-same-head",
        "branch": waiting["branch"],
        "head": waiting["head"],
        "body": "## Summary\n\nDifferent multipart body.\n",
        "bodyParts": [p1, p2],
        "partFiles": [".factory/review-parts/part-1.md", ".factory/review-parts/part-2.md"],
    }
    settled = handoff_intake._settle_same_head(
        run.factory(),
        st,
        waiting,
        cell,
        None,
        req,
        [],
        "2030-01-01T10:00:00Z",
        lambda: None,
    )
    assert settled is True
    assert waiting["bodyText"] == "## Summary\n\nOriginal single-body review.\n"
    assert waiting.get("bodyParts") is None
    assert cell.get("bodyParts") is None

    # When waiting had no bodyText yet, body + bodyParts attach atomically together.
    waiting["bodyText"] = None
    cell["bodyText"] = None
    settled2 = handoff_intake._settle_same_head(
        run.factory(),
        st,
        waiting,
        cell,
        None,
        {**req, "id": "r-same-head-2"},
        [],
        "2030-01-01T10:01:00Z",
        lambda: None,
    )
    assert settled2 is True
    assert waiting["bodyText"] == req["body"]
    assert waiting["bodyParts"] == [p1, p2]
    assert cell["bodyParts"] == [p1, p2]


def test_draft_multipart_repaired_to_single_body_marks_ready_and_merges(make_run, monkeypatch):
    """A paused draft PR with partial part comments repaired to single-body cleans up & merges."""
    body_v1, parts_v1 = _render_4510_fixture(36, budget=2_000, file_prefix="scripts/v1")
    single_body = _make_single_body()
    paths_v1 = [f".factory/review-parts/part-{i}.md" for i in range(1, len(parts_v1) + 1)]
    run = make_run(
        "running",
        worktrees={
            "wt/export-csv": {
                "files": {
                    ".factory/pr-body.md": body_v1,
                    **dict(zip(paths_v1, parts_v1, strict=True)),
                }
            }
        },
    )
    with run.store.update("attach parts") as st:
        st["queue"] = st["queue"][:1]
        st["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        st["queue"][0]["partFiles"] = paths_v1
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = paths_v1

    # Simulate a lost-reply failure AFTER posting the first bot part comment on PR 600.
    from botcore_factory.fixture_parts import FixtureGitHub
    from botcore_factory.world import WorldError

    orig_sync = FixtureGitHub.sync_pr_review_parts
    fail_once = {"armed": True}

    def partial_sync(self, pr: int, parts):
        if fail_once["armed"] and parts:
            fail_once["armed"] = False
            found = self._prs()[str(pr)]
            found.setdefault("comments", []).append(
                {"id": 101, "author": str(found.get("author") or "bot"), "body": parts[0]}
            )
            self.store.save()
            raise WorldError("lost reply after first comment")
        return orig_sync(self, pr, parts)

    monkeypatch.setattr(FixtureGitHub, "sync_pr_review_parts", partial_sync)

    run_steps(run, 2, body_check=CHECK)
    assert run.state()["lane"]["paused"] is True
    assert prs(run)["600"]["draft"] is True
    assert len(prs(run)["600"]["comments"]) == 1

    # Repair to a single-body review (no parts) without manually setting hadReviewParts:
    # the pre-write hadReviewParts flag must trigger deletion of the orphaned partial comment.
    run.change_world(
        outcomes={"checks": {"feat/export-csv": "success"}},
        worktrees={
            "wt/export-csv": {
                "head": "e5f6a7b",
                "review": {"head": "e5f6a7b"},
                "files": {".factory/pr-body.md": single_body},
            }
        },
    )
    with run.store.update("resume lane") as st:
        st["lane"]["paused"] = False
        st["lane"].pop("pauseReason", None)
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": CHECK})
    queue.enqueue(
        factory,
        "wt/export-csv",
        "feat: shorter review",
        ".factory/pr-body.md",
        part_files=[],
    )
    run_steps(run, 3, body_check=CHECK)
    assert prs(run)["600"].get("comments", []) == []
    assert prs(run)["600"].get("draft") is False
    assert prs(run)["600"]["state"] == "MERGED"


def test_pr_open_draft_finalization_charges_both_body_edit_and_mark_ready_writes(tmp_path: Path):
    fixture = {
        "now": "2030-01-01T10:00:00Z",
        "refs": {"refs/heads/feat/budget": "c" * 40},
        "pullRequests": [],
        "allowedMergeMethods": ["squash"],
    }
    harness = FakeGatewayHarness(tmp_path / "gw-budget", fixture=fixture)
    gw = harness.gateway("lane")
    # Budget of 2: 1 write opens the draft, leaving 1 write — insufficient for body edit + ready.
    gw.config.writes_per_hour["lane"] = 2
    opened = harness.call(
        "lane",
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/budget",
            "title": "feat: draft",
            "body": "Placeholder",
            "closes": [],
            "draft": True,
        },
    )
    assert opened["success"] and opened["data"]["draft"] is True
    pr_num = opened["data"]["number"]

    blocked = harness.call(
        "lane",
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/budget",
            "title": "feat: draft",
            "body": "Final body",
            "closes": [],
            "draft": False,
        },
    )
    assert not blocked["success"] and blocked["error"]["code"] == "WRITE_BUDGET_EXCEEDED"
    pull = harness.raw_github.pull(harness.repo, pr_num)
    assert pull["body"] == "Placeholder" and pull["draft"] is True

    # Raising the budget by 1 (now 2 writes left) allows both mutations together.
    gw.config.writes_per_hour["lane"] = 3
    finalized = harness.call(
        "lane",
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/budget",
            "title": "feat: draft",
            "body": "Final body",
            "closes": [],
            "draft": False,
        },
    )
    assert finalized["success"] and finalized["data"]["draft"] is False
    pull_after = harness.raw_github.pull(harness.repo, pr_num)
    assert pull_after["body"] == "Final body" and pull_after["draft"] is False


def test_multipart_repair_reconciles_or_pauses_when_pr_changes_after_push(make_run, monkeypatch):
    """If an open PR closes after pre-push part sync and open_pr returns a new PR, never advance
    the unsynced PR into merging."""
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)
    run = make_run(
        "running",
        worktrees={"wt/export-csv": {"files": files}},
        pushed={"feat/export-csv": "old-head"},
        prs={
            "600": {
                "branch": "feat/export-csv",
                "base": "main",
                "title": "feat: old",
                "body": "Old body",
                "head": "old-head",
                "state": "OPEN",
                "comments": [],
            }
        },
    )
    with run.store.update("attach parts") as st:
        st["queue"] = st["queue"][:1]
        st["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        st["queue"][0]["partFiles"] = part_paths
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = part_paths

    from botcore_factory.fixture_parts import FixtureGitHub

    orig_open_pr = FixtureGitHub.open_pr

    def switched_pr(self, branch, title, body_arg, base="main", closes=None, *, draft=None):
        # Simulate PR 600 closing right before open_pr, so GitHub creates PR 601 without parts.
        if "600" in self._prs() and self._prs()["600"]["state"] == "OPEN":
            self._prs()["600"]["state"] = "CLOSED"
            self.store.data["nextPr"] = 601
            self.store.save()
        return orig_open_pr(self, branch, title, body_arg, base, closes, draft=draft)

    monkeypatch.setattr(FixtureGitHub, "open_pr", switched_pr)

    run_steps(run, 2, body_check=CHECK)
    assert run.state()["lane"]["paused"] is True
    assert entry_of(run, "feat/export-csv")["state"] != "merging"


def test_multipart_repair_reenters_draft_flow_when_pr_closes_during_push(make_run, monkeypatch):
    """When PR 600 closes during push_head (before open_pr_number), _open_pr_after_push resets
    edited_pr=None, opens PR 601 as draft+placeholder, posts all parts, marks ready, and merges."""
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)
    run = make_run(
        "running",
        worktrees={"wt/export-csv": {"files": files}},
        pushed={"feat/export-csv": "old-head"},
        prs={
            "600": {
                "branch": "feat/export-csv",
                "base": "main",
                "title": "feat: old",
                "body": "Old body",
                "head": "old-head",
                "state": "OPEN",
                "comments": [],
            }
        },
    )
    with run.store.update("attach parts") as st:
        st["queue"] = st["queue"][:1]
        st["queue"][0]["bodyFile"] = ".factory/pr-body.md"
        st["queue"][0]["partFiles"] = part_paths
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = ".factory/pr-body.md"
        cell["partFiles"] = part_paths

    from botcore_factory.fixture_parts import FixtureGit

    orig_push = FixtureGit.push_head

    def push_then_close_pr(self, path, branch, head, lease=None, *, no_verify=False):
        orig_push(self, path, branch, head, lease, no_verify=no_verify)
        if (
            "600" in self.store.data.get("prs", {})
            and self.store.data["prs"]["600"]["state"] == "OPEN"
        ):
            self.store.data["prs"]["600"]["state"] = "CLOSED"
            self.store.data["nextPr"] = 601
            self.store.save()

    monkeypatch.setattr(FixtureGit, "push_head", push_then_close_pr)

    run_steps(run, 3, body_check=CHECK)
    assert run.state()["lane"]["paused"] is False
    pr_601 = prs(run)["601"]
    assert pr_601["draft"] is False
    assert len(pr_601["comments"]) == len(parts)
    assert pr_601["state"] == "MERGED"
    assert _check_pr_with_4510_ci_ok(pr_601["body"], "bot", pr_601["comments"])["ok"] is True


def test_local_enqueue_clears_stale_remote_body_text_alongside_body_parts(make_run):
    """A local repair of a remotely handed-off cell must clear stale bodyText as well as
    bodyParts so pr_body and pr_review_parts never pair old remote body with new local parts."""
    body, parts = _render_4510_fixture(36, budget=2_000)
    files = {".factory/pr-body.md": body}
    part_paths = []
    for idx, part_text in enumerate(parts, 1):
        rel = f".factory/review-parts/part-{idx}.md"
        files[rel] = part_text
        part_paths.append(rel)

    run = make_run(
        "running",
        worktrees={
            "wt/export-csv": {"head": "a1b2c3d", "review": {"head": "a1b2c3d"}, "files": files}
        },
    )
    stale_remote_body = "## Summary\n\nStale single-body from earlier remote handoff.\n"
    with run.store.update("seed stale remote handoff cell") as st:
        st["queue"] = []
        cell = next(c for c in st["cells"] if c["branch"] == "feat/export-csv")
        cell["state"] = "ejected"
        cell["bodyText"] = stale_remote_body
        cell["bodyParts"] = [_make_part(1, 1, [1])]

    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": CHECK})
    queue.enqueue(
        factory,
        "wt/export-csv",
        "feat: local repair",
        ".factory/pr-body.md",
        part_files=part_paths,
    )
    cell_after = next(c for c in run.state()["cells"] if c["branch"] == "feat/export-csv")
    assert cell_after.get("bodyText") is None
    assert cell_after.get("bodyParts") is None

    # Advancing through merge uses the new local multipart body matching the new local parts.
    run_steps(run, 3, body_check=CHECK)
    pr_state = prs(run)["600"]
    assert pr_state["body"].startswith(body.strip())
    assert pr_state["body"] != stale_remote_body
    assert _check_pr_with_4510_ci_ok(pr_state["body"], "bot", pr_state["comments"])["ok"] is True


def test_multibyte_utf8_parts_respect_gateway_65536_byte_limit(make_run):
    """Rendered multi-byte UTF-8 parts stay under 60,000 bytes, and >65,536-byte parts are refused
    before enqueue/handoff pushes."""
    body, rendered_parts = _render_4510_fixture(
        400, budget=60_000, file_prefix="ディレクトリ/長いファイル名/テスト"
    )
    assert len(rendered_parts) >= 2
    for part in rendered_parts:
        assert len(part.encode("utf-8")) <= 60_000
    assert (
        _check_pr_with_4510_ci_ok(
            body,
            BOT,
            [{"id": i, "author": BOT, "body": p} for i, p in enumerate(rendered_parts, 1)],
        )["ok"]
        is True
    )

    # A part under 65,536 characters but over 65,536 UTF-8 bytes is refused by validate_review_parts
    # and by fast lane-enqueue before any push.
    jp_filler = "あ" * 23_000  # 23,000 chars, 69,000 UTF-8 bytes (> 65,536)
    over_byte_part = (
        "```afd-findings-part\n"
        '{"format":"afd-findings-part","version":1,"part":1,"of":1}\n'
        f'{{"id":"1","summary":"{jp_filler}"}}\n'
        "```\n"
    )
    assert len(over_byte_part) < 65_536
    assert len(over_byte_part.encode("utf-8")) > 65_536
    err = validate_review_parts([over_byte_part])
    assert err is not None and "65536" in err

    run = make_run(
        "running",
        worktrees={
            "wt/export-csv": {
                "head": "a1b2c3d",
                "review": {"head": "a1b2c3d"},
                "files": {
                    ".factory/pr-body.md": "## Summary\n\nJP.\n",
                    ".factory/review-parts/part-1.md": over_byte_part,
                },
            }
        },
    )
    with pytest.raises(Refusal) as exc_info:
        queue.enqueue(
            run.factory(),
            "wt/export-csv",
            "feat: multibyte",
            ".factory/pr-body.md",
            part_files=[".factory/review-parts/part-1.md"],
        )
    assert exc_info.value.code == "BODY_INVALID"


def test_review_part_parser_preserves_unicode_line_separators_in_json_strings():
    """Python parse_review_part splits only on LF/CRLF like findings-parts.mjs, so U+2028/U+2029
    inside a JSON string literal does not break finding parsing."""
    reason_with_ls = "line one\u2028line two\u2029end"
    part = (
        "```afd-findings-part\n"
        '{"format":"afd-findings-part","version":1,"part":1,"of":1}\n'
        '{"id":"1","pass":1,"label":"improvement","class":"logic","file":"a.py","lines":"1",'
        f'"disposition":"declined","reason":"{reason_with_ls}"}}\n'
        "```\n"
    )
    parsed = parse_review_part(part)
    assert not isinstance(parsed, str), f"expected parsed tuple, got error: {parsed}"
    part_num, of_num, lines = parsed
    assert (part_num, of_num) == (1, 1)
    assert len(lines) == 1
    assert json.loads(lines[0])["reason"] == reason_with_ls


def _build_legacy_lane_host(
    harness: FakeGatewayHarness,
    *,
    include_draft: bool,
    include_pr_review_parts: bool,
) -> Any:
    """Build a real ``CommandHost`` matching installed gateway ``09b27a02a5``'s command registry
    and input validator (optionally toggling ``draft`` on ``pr-open`` and ``pr-review-parts``)."""
    from botcore.context import ExecutionContext
    from botcore.host import CommandHost

    from botcore_factory.gateway.commands import POLICIES, Name, Repo, make_commands

    gw = harness.gateway("lane")
    ctx = ExecutionContext(harness.data_dir, profile="remote-caller")
    host = CommandHost("gateway-lane", ctx)
    commands = make_commands("lane", lambda: gw, "gateway-lane")
    for cmd_name, handler in commands.items():
        if cmd_name == "pr-review-parts" and not include_pr_review_parts:
            continue
        if cmd_name == "pr-open" and not include_draft:

            async def legacy_pr_open(
                repo: Repo,
                branch: Name,
                title: Name,
                body: str,
                closes: list[int] | None = None,
                base: Name = "main",
            ) -> Any:
                """Open the branch's pull request, or update the open one (09b27a02a5 signature)."""
                from botcore_factory.gateway.service import guard

                return guard(lambda: gw.pr_open(repo, branch, title, body, closes or [], base))

            host.register(cmd_name, legacy_pr_open, POLICIES[cmd_name])
            continue
        host.register(cmd_name, handler, POLICIES[cmd_name])
    return host


class _HostGatewayClient:
    """``GatewayClient`` backed directly by a ``CommandHost`` (real validator + catalog)."""

    def __init__(self, host: Any, route: str = "lane") -> None:
        self._host = host
        self.route = route
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.catalog_calls = 0

    def call(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        on_behalf_of: str | None = None,
    ) -> dict[str, Any]:
        import asyncio

        from afd import Actor
        from afd.core.commands import CommandContext

        self.calls.append((command, dict(arguments or {})))
        ctx = CommandContext(actor=Actor(kind="service", id="lane@workstation"))
        res = asyncio.run(self._host.execute(command, arguments or {}, ctx))
        return res.model_dump(mode="json", exclude_none=True)

    def catalog(self) -> dict[str, Any]:
        self.catalog_calls += 1
        return {
            "name": self._host.name,
            "route": self.route,
            "profile": self._host.context.profile,
            "commands": self._host.catalog(),
            "topics": sorted(self._host.docs),
        }

    def upload(self, data: bytes, params: dict[str, Any] | None = None) -> dict[str, Any]:
        return {"success": True, "data": {"id": "u-test"}}


def _make_gh_backed_lane(
    make_run: Any,
    harness: FakeGatewayHarness,
    client: Any,
    *,
    open_prs_by_branch: dict[str, list[dict[str, Any]]] | None = None,
    worktrees: dict[str, Any] | None = None,
) -> tuple[Any, Any, Any]:
    """Wire a real ``GhGitHub`` (talking to ``client``) into a ``Factory`` over fixture git."""
    import dataclasses

    pr_map = open_prs_by_branch or {}

    run = make_run("running")
    if worktrees:
        run.change_world(worktrees=worktrees)
    this_machine = str(run.world_data().get("thisMachine") or "workstation")

    def fake_run(argv: list[str], cwd: str | None = None, env: Any = None) -> str:
        if argv[:3] == ["gh", "variable", "get"]:
            return this_machine
        if argv[:3] == ["gh", "pr", "list"]:
            head_idx = argv.index("--head") + 1
            return json.dumps(pr_map.get(argv[head_idx], []))
        if argv[:3] == ["gh", "repo", "view"]:
            return json.dumps({"nameWithOwner": harness.repo})
        if argv[:3] == ["gh", "issue", "view"]:
            return json.dumps({"labels": []})
        raise AssertionError(f"Unexpected gh call: {argv}")

    gh = GhGitHub(fake_run, gateway=client, repository=harness.repo)
    factory = run.factory()
    # Bind factory.store to run.store's directory before swapping world.github to GhGitHub.
    _ = factory.store
    factory.world = dataclasses.replace(factory.world, github=gh)
    factory.config = factory.config.model_copy(update={"body_check": []})
    return run, factory, gh


def _ejected_events(factory: Any, branch: str | None = None) -> list[dict[str, Any]]:
    events = factory.store.read().get("events", [])
    return [
        ev
        for ev in events
        if ev.get("type") == "ejected" and (branch is None or ev.get("branch") == branch)
    ]


def test_lane_refuses_multipart_entry_when_installed_gateway_lacks_draft_and_pr_review_parts(
    make_run, tmp_path
):
    """Against installed gateway 09b27a02a5 (no ``draft`` on ``pr-open``, no ``pr-review-parts``),
    a new local multipart review is refused before any push, the lane is not paused, and an
    ordinary single-body entry queued behind it proceeds and opens its PR cleanly."""
    body, rendered_parts = _render_4510_fixture(24, budget=1_600)
    assert len(rendered_parts) >= 2
    valid_head = "a" * 40
    single_head = "b" * 40
    harness = FakeGatewayHarness(
        tmp_path / "installed-09b27a02a5",
        fixture={
            "branches": {"main": "9" * 40, "feat/single-body": single_head},
            "issues": [
                {
                    "number": 42,
                    "title": "Multipart",
                    "state": "open",
                    "labels": ["status:in-progress"],
                },
                {
                    "number": 43,
                    "title": "Single",
                    "state": "open",
                    "labels": ["status:in-progress"],
                },
            ],
            "claims": [
                {
                    "issue": 42,
                    "branch": "feat/export-csv",
                    "machine": "ws",
                    "until": "2030-01-02T00:00:00Z",
                },
                {
                    "issue": 43,
                    "branch": "feat/single-body",
                    "machine": "ws",
                    "until": "2030-01-02T00:00:00Z",
                },
            ],
        },
    )
    legacy_host = _build_legacy_lane_host(
        harness, include_draft=False, include_pr_review_parts=False
    )
    client = _HostGatewayClient(legacy_host)

    # Confirm the simulated 09b27a02a5 gateway rejects both capabilities exactly as deployed.
    draft_probe = client.call(
        "pr-open",
        {
            "repo": harness.repo,
            "branch": "feat/export-csv",
            "title": "probe",
            "body": "body",
            "draft": True,
        },
    )
    assert draft_probe["success"] is False
    assert draft_probe["error"]["code"] == "VALIDATION_ERROR"
    parts_probe = client.call(
        "pr-review-parts", {"repo": harness.repo, "number": 1, "parts": rendered_parts}
    )
    assert parts_probe["success"] is False
    assert parts_probe["error"]["code"] == "COMMAND_NOT_FOUND"
    client.calls.clear()

    run, factory, gh = _make_gh_backed_lane(
        make_run,
        harness,
        client,
        worktrees={
            "wt/export-csv": {
                "head": valid_head,
                "review": {"head": valid_head},
                "files": {
                    ".factory/pr-body.md": body,
                    **{
                        f".factory/review-parts/part-{idx}.md": text
                        for idx, text in enumerate(rendered_parts, 1)
                    },
                },
            },
            "wt/single-body": {
                "head": single_head,
                "review": {"head": single_head},
                "files": {".factory/pr-body.md": "## Summary\n\nSingle body change.\n"},
            },
        },
    )
    assert gh.missing_review_parts_capabilities() == ("draft", "pr-review-parts")

    factory.world.git.prepare_slot("slot-1", "feat/single-body", single_head)
    part_paths = [
        f".factory/review-parts/part-{idx}.md" for idx in range(1, len(rendered_parts) + 1)
    ]
    base = factory.world.git.fetch_base("main")
    with run.store.update("seed validated multipart and single-body entries") as state:
        state["cells"].append(
            {
                "branch": "feat/single-body",
                "issues": [43],
                "worktree": "wt/single-body",
                "state": "queued",
                "attempt": 1,
            }
        )
        export_cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
        export_cell["partFiles"] = list(part_paths)
        state["queue"] = [
            {
                "branch": "feat/export-csv",
                "issues": [42],
                "head": valid_head,
                "validatedHead": valid_head,
                "base": base,
                "path": "slots/slot-0",
                "state": "validated",
                "attempt": 1,
                "title": "feat: multipart review",
                "bodyFile": ".factory/pr-body.md",
                "partFiles": list(part_paths),
            },
            {
                "branch": "feat/single-body",
                "issues": [43],
                "head": single_head,
                "validatedHead": single_head,
                "base": base,
                "path": "slots/slot-1",
                "state": "validated",
                "attempt": 1,
                "title": "feat: ordinary single body",
                "bodyFile": ".factory/pr-body.md",
            },
        ]

    # Tick 1: multipart entry is refused BEFORE any push or PR call, lane stays unpaused.
    lane.step(factory, poll_inbox=False)
    after_first = run.state()
    assert after_first["lane"]["paused"] is False
    assert [e["branch"] for e in after_first["queue"]] == ["feat/single-body"]
    assert "feat/export-csv" not in run.world_data().get("pushed", {})
    assert not any(
        cmd in ("pr-open", "pr-review-parts", "verification-record", "branch-push")
        for cmd, _ in client.calls
    )
    ejected = _ejected_events(factory, "feat/export-csv")
    assert len(ejected) == 1
    assert ejected[0]["reason"] == "pr-failed"
    assert ejected[0]["excused"] is not None
    assert "draft" in ejected[0]["detail"] and "pr-review-parts" in ejected[0]["detail"]

    # Tick 2: the ordinary single-body entry behind it proceeds normally on the same old gateway.
    lane.step(factory, poll_inbox=False)
    after_second = run.state()
    assert after_second["lane"]["paused"] is False
    assert after_second["queue"][0]["branch"] == "feat/single-body"
    assert after_second["queue"][0]["state"] == "merging"
    assert run.world_data().get("pushed", {}).get("feat/single-body") == single_head
    called_commands = [cmd for cmd, _ in client.calls]
    assert "verification-record" in called_commands
    assert "pr-open" in called_commands
    assert "pr-review-parts" not in called_commands
    pr_open_args = next(args for cmd, args in client.calls if cmd == "pr-open")
    assert "draft" not in pr_open_args


@pytest.mark.parametrize(
    ("include_draft", "include_pr_review_parts", "expected_missing"),
    [
        (False, True, ("draft",)),
        (True, False, ("pr-review-parts",)),
        (False, False, ("draft", "pr-review-parts")),
    ],
)
def test_lane_refuses_new_and_existing_pr_when_either_gateway_capability_is_missing(
    make_run,
    tmp_path,
    include_draft: bool,
    include_pr_review_parts: bool,
    expected_missing: tuple[str, ...],
):
    """Missing either ``draft`` or ``pr-review-parts`` refuses both new local multipart entries
    and existing-PR repairs (including single-body cleanup when ``hadReviewParts`` is set) before
    any push or PR mutation, without pausing the lane."""
    body, rendered_parts = _render_4510_fixture(24, budget=1_600)
    valid_head = "c" * 40
    part_paths = [
        f".factory/review-parts/part-{idx}.md" for idx in range(1, len(rendered_parts) + 1)
    ]
    for mode in ("new-multipart", "existing-multipart", "existing-cleanup"):
        sub = tmp_path / f"{mode}-{include_draft}-{include_pr_review_parts}"
        fixture = _pr_fixture(
            number=88,
            branch="feat/export-csv",
            comments=(
                [{"id": 501, "author": BOT, "body": rendered_parts[0]}]
                if mode != "new-multipart"
                else []
            ),
        )
        if mode == "new-multipart":
            fixture["pullRequests"] = []
        else:
            fixture["pullRequests"][0]["body"] = "original untouched body"
        harness = FakeGatewayHarness(sub, fixture=fixture)
        host = _build_legacy_lane_host(
            harness,
            include_draft=include_draft,
            include_pr_review_parts=include_pr_review_parts,
        )
        client = _HostGatewayClient(host)
        open_prs = (
            {}
            if mode == "new-multipart"
            else {
                "feat/export-csv": [
                    {"number": 88, "title": "existing PR", "isCrossRepository": False}
                ]
            }
        )
        run, factory, gh = _make_gh_backed_lane(
            make_run,
            harness,
            client,
            open_prs_by_branch=open_prs,
            worktrees={
                "wt/export-csv": {
                    "head": valid_head,
                    "review": {"head": valid_head},
                    "files": {
                        ".factory/pr-body.md": (
                            "## Summary\n\nSingle body.\n" if mode == "existing-cleanup" else body
                        ),
                        **{
                            f".factory/review-parts/part-{idx}.md": text
                            for idx, text in enumerate(rendered_parts, 1)
                        },
                    },
                }
            },
        )
        assert gh.missing_review_parts_capabilities() == expected_missing

        base = factory.world.git.fetch_base("main")
        with run.store.update(f"seed {mode}") as state:
            entry: dict[str, Any] = {
                "branch": "feat/export-csv",
                "issues": [42],
                "head": valid_head,
                "validatedHead": valid_head,
                "base": base,
                "path": "wt/export-csv",
                "state": "validated",
                "attempt": 1,
                "title": "feat: repair",
                "bodyFile": ".factory/pr-body.md",
            }
            export_cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
            if mode == "existing-cleanup":
                # Leave hadReviewParts off the queue entry to prove cell-level tracking alone
                # triggers the pre-push capability check on a re-enqueued cleanup repair.
                export_cell["hadReviewParts"] = True
            else:
                entry["partFiles"] = list(part_paths)
                export_cell["partFiles"] = list(part_paths)
            state["queue"] = [entry]

        lane.step(factory, poll_inbox=False)

        after = run.state()
        assert after["lane"]["paused"] is False
        assert after["queue"] == []
        assert "feat/export-csv" not in run.world_data().get("pushed", {})
        assert not any(
            cmd in ("pr-open", "pr-review-parts", "verification-record", "branch-push")
            for cmd, _ in client.calls
        )
        if mode != "new-multipart":
            pr_after = harness.raw_github.pull(harness.repo, 88)
            assert pr_after is not None and pr_after["body"] == "original untouched body"
            assert len(harness.raw_github.comments(harness.repo, 88)) == 1
        ejected = _ejected_events(factory, "feat/export-csv")
        assert len(ejected) == 1
        assert ejected[0]["reason"] == "pr-failed"
        for cap in expected_missing:
            assert cap in ejected[0]["detail"]


def test_gateway_catalog_outage_pauses_lane_while_missing_catalog_method_fails_closed(
    make_run, tmp_path
):
    """A genuine ``GATEWAY_UNAVAILABLE`` on ``catalog()`` pauses the lane rather than ejecting,
    whereas a client without ``catalog()`` fails closed (refusing only the entry) and an upgraded
    gateway reports zero missing capabilities."""
    body, rendered_parts = _render_4510_fixture(24, budget=1_600)
    valid_head = "d" * 40
    part_paths = [
        f".factory/review-parts/part-{idx}.md" for idx in range(1, len(rendered_parts) + 1)
    ]

    # 1. Upgraded FakeGatewayHarness exposes both draft and pr-review-parts via catalog().
    upgraded = FakeGatewayHarness(tmp_path / "upgraded", fixture=_pr_fixture(number=90))
    gh_upgraded = GhGitHub(
        lambda *_: "[]", gateway=upgraded.client("lane"), repository=upgraded.repo
    )
    assert gh_upgraded.missing_review_parts_capabilities() == ()

    # 2. Client without a catalog() method fails closed (refuses only that entry, never pauses).
    class _NoCatalogClient:
        def call(
            self, command: str, arguments: Any = None, *, on_behalf_of: Any = None
        ) -> dict[str, Any]:
            raise AssertionError(f"call({command}) must not run before capability check")

        def upload(self, data: bytes, params: Any = None) -> dict[str, Any]:
            return {"success": True, "data": {"id": "u"}}

    run_nc, factory_nc, gh_nc = _make_gh_backed_lane(
        make_run,
        upgraded,
        _NoCatalogClient(),
        worktrees={
            "wt/export-csv": {
                "head": valid_head,
                "review": {"head": valid_head},
                "files": {
                    ".factory/pr-body.md": body,
                    **{
                        f".factory/review-parts/part-{idx}.md": text
                        for idx, text in enumerate(rendered_parts, 1)
                    },
                },
            }
        },
    )
    assert gh_nc.missing_review_parts_capabilities() == ("draft", "pr-review-parts")
    base_nc = factory_nc.world.git.fetch_base("main")
    with run_nc.store.update("seed no-catalog entry") as state_nc:
        state_nc["queue"] = [
            {
                "branch": "feat/export-csv",
                "issues": [42],
                "head": valid_head,
                "validatedHead": valid_head,
                "base": base_nc,
                "path": "wt/export-csv",
                "state": "validated",
                "attempt": 1,
                "title": "feat: no-catalog",
                "bodyFile": ".factory/pr-body.md",
                "isUi": False,
                "screensHead": valid_head,
                "partFiles": list(part_paths),
            }
        ]
    actions_nc = lane.step(factory_nc, poll_inbox=False)
    assert run_nc.state()["lane"]["paused"] is False, (actions_nc, run_nc.state())
    assert run_nc.state()["queue"] == [], (actions_nc, run_nc.state())
    assert "feat/export-csv" not in run_nc.world_data().get("pushed", {})

    # 3. Transient GATEWAY_UNAVAILABLE from catalog() pauses the lane without ejecting the entry.
    class _OutageClient:
        def call(
            self, command: str, arguments: Any = None, *, on_behalf_of: Any = None
        ) -> dict[str, Any]:
            raise AssertionError("call must not run on catalog outage")

        def catalog(self) -> dict[str, Any]:
            return {
                "success": False,
                "error": {
                    "code": "GATEWAY_UNAVAILABLE",
                    "message": "gateway temporarily unreachable",
                    "suggestion": "retry",
                },
            }

        def upload(self, data: bytes, params: Any = None) -> dict[str, Any]:
            return {"success": False, "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"}}

    run_down, factory_down, _ = _make_gh_backed_lane(
        make_run,
        upgraded,
        _OutageClient(),
        worktrees={
            "wt/export-csv": {
                "head": valid_head,
                "review": {"head": valid_head},
                "files": {
                    ".factory/pr-body.md": body,
                    **{
                        f".factory/review-parts/part-{idx}.md": text
                        for idx, text in enumerate(rendered_parts, 1)
                    },
                },
            }
        },
    )
    base_down = factory_down.world.git.fetch_base("main")
    with run_down.store.update("seed outage entry") as state_down:
        state_down["queue"] = [
            {
                "branch": "feat/export-csv",
                "issues": [42],
                "head": valid_head,
                "validatedHead": valid_head,
                "base": base_down,
                "path": "wt/export-csv",
                "state": "validated",
                "attempt": 1,
                "title": "feat: outage",
                "bodyFile": ".factory/pr-body.md",
                "isUi": False,
                "screensHead": valid_head,
                "partFiles": list(part_paths),
            }
        ]
    lane.step(factory_down, poll_inbox=False)
    after_down = run_down.state()
    assert after_down["lane"]["paused"] is True
    assert len(after_down["queue"]) == 1
    assert "feat/export-csv" not in run_down.world_data().get("pushed", {})


def test_single_body_entry_with_stale_had_review_parts_proceeds_when_no_open_pr(make_run, tmp_path):
    """A single-body entry with no open PR does not need ``draft`` or ``pr-review-parts``, even if
    its cell still carries ``hadReviewParts`` from a prior PR that was closed."""
    single_head = "e" * 40
    harness = FakeGatewayHarness(
        tmp_path / "stale-flag-no-pr",
        fixture={
            "branches": {"main": "9" * 40, "feat/export-csv": single_head},
            "issues": [
                {"number": 42, "title": "Single", "state": "open", "labels": ["status:in-progress"]}
            ],
            "claims": [
                {
                    "issue": 42,
                    "branch": "feat/export-csv",
                    "machine": "ws",
                    "until": "2030-01-02T00:00:00Z",
                }
            ],
        },
    )
    legacy_host = _build_legacy_lane_host(
        harness, include_draft=False, include_pr_review_parts=False
    )
    client = _HostGatewayClient(legacy_host)
    run, factory, _ = _make_gh_backed_lane(
        make_run,
        harness,
        client,
        open_prs_by_branch={},
        worktrees={
            "wt/export-csv": {
                "head": single_head,
                "review": {"head": single_head},
                "files": {".factory/pr-body.md": "## Summary\n\nPlain single-body PR.\n"},
            }
        },
    )
    factory.world.git.prepare_slot("slot-0", "feat/export-csv", single_head)
    base = factory.world.git.fetch_base("main")
    with run.store.update("seed single-body entry with stale hadReviewParts") as state:
        export_cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
        export_cell["hadReviewParts"] = True
        state["queue"] = [
            {
                "branch": "feat/export-csv",
                "issues": [42],
                "head": single_head,
                "validatedHead": single_head,
                "base": base,
                "path": "slots/slot-0",
                "state": "validated",
                "attempt": 1,
                "title": "feat: plain single body",
                "bodyFile": ".factory/pr-body.md",
            }
        ]
    lane.step(factory, poll_inbox=False)
    after = run.state()
    assert after["lane"]["paused"] is False
    assert after["queue"][0]["state"] == "merging"
    assert run.world_data().get("pushed", {}).get("feat/export-csv") == single_head
    assert "pr-review-parts" not in [cmd for cmd, _ in client.calls]


def test_remote_multipart_handoff_validation_error_suggests_gateway_upgrade(make_run):
    """When an older gateway refuses multipart inbox files with ``VALIDATION_ERROR``,
    ``lane_handoff`` tells the caller to upgrade the gateway instead of blaming the network."""
    body, rendered_parts = _render_4510_fixture(24, budget=1_600)
    part_paths = [
        f".factory/review-parts/part-{idx}.md" for idx in range(1, len(rendered_parts) + 1)
    ]
    run = make_run("running")
    run.change_world(
        thisMachine="remote-mac",
        handoffStatus={
            "laneHost": "workstation",
            "running": True,
            "paused": False,
            "updatedAt": "2030-01-01T10:00:00Z",
            "queue": [],
            "cells": [],
        },
        worktrees={
            "wt/parser": {
                "branch": "feat/remote-parts",
                "head": "f" * 40,
                "base": "main-0",
                "review": {"head": "f" * 40},
                "files": {
                    ".factory/pr-body.md": body,
                    **dict(zip(part_paths, rendered_parts, strict=True)),
                },
            }
        },
        outcomes={
            "handoffInbox": "fail: VALIDATION_ERROR: inbox ref accepts only request.json",
        },
    )
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": []})
    with pytest.raises(Refusal) as exc_info:
        handoff.lane_handoff(
            factory,
            "wt/parser",
            "feat: remote multipart",
            ".factory/pr-body.md",
            part_files=part_paths,
            session=True,
        )
    assert exc_info.value.code == "WRITE_FAILED"
    assert "upgrade the factory gateway" in exc_info.value.suggestion
