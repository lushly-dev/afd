"""Lushly ``factory/security-review`` check publication, revocation and reconciliation (#4981).

Exercises synthetic review records and ``FakeGitHub`` across direct heads, clean-merge carried
heads, writer binding (#4365), record replacement without a second push, stale/out-of-order
publication, overlapping updates, same-head retries, partial API errors, restart recovery,
transition back to a valid pass, admission refusal after failed refresh, and fail-closed
consumer evaluation.
"""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from gateway_test_helper import FakeGatewayHarness
from test_gateway_review_carry import Clone, git

from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable
from botcore_factory.gateway.reviews import (
    REVIEW,
    SECURITY_AUDITOR_LANE,
    SECURITY_REVIEW,
    evaluate_security_review_checks,
)
from botcore_factory.gateway.server import build_gateway_app
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.service_security_reviews import (
    reconcile_pending_security_reviews,
    sync_security_review_entry,
)
from botcore_factory.gateway.state import GatewayState
from botcore_factory.gateway.uploads import mirror_merged_from, mirror_path

LUSHLY = "lushly-dev/lushly"
AFD = "lushly-dev/afd"
APP_ID = 5777732
BOT = "factory-bot[bot]"
SELF = {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"}
GENERAL = {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"}
AUDITOR_PASS = {
    "lane": SECURITY_AUDITOR_LANE,
    "model": "gpt-6.2-astra",
    "effort": "high",
    "verdict": "pass",
}
AUDITOR_FAIL = {**AUDITOR_PASS, "verdict": "fail"}


def _harness(
    tmp_path: Path,
    *,
    repo: str = LUSHLY,
    writers_required: bool = False,
    app_id: int = APP_ID,
) -> tuple[FakeGatewayHarness, Clone]:
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        repo=repo,
        config_extra={
            "writers": {"required": writers_required},
            "github_app": {"appId": app_id, "installationId": 99},
        },
    )
    gw.raw_github.app_id = app_id
    clone = Clone(tmp_path)
    clone.commit("main.txt", "base\n")
    return gw, clone


def _on_main(gw: FakeGatewayHarness, clone: Clone, commit: str, repo: str = LUSHLY) -> None:
    upload = gw.upload("lane", clone.bundle(commit), {"repo": repo})
    assert upload["success"], upload
    mirror = mirror_path(gw.data_dir, repo)
    subprocess.run(
        ["git", "--git-dir", str(mirror), "update-ref", "refs/heads/main", commit], check=True
    )


def _record(
    gw: FakeGatewayHarness,
    head: str,
    lanes: list[dict[str, Any]],
    *,
    repo: str = LUSHLY,
    branch: str = "feat/sec",
    route: str = "cell",
    token: Any = None,
) -> dict[str, Any]:
    client = gw.client(route, token=token) if token is not None else gw.client(route)
    return client.call(
        "review-record",
        {"repo": repo, "branch": branch, "head": head, "lanes": lanes},
    )


def _push(
    gw: FakeGatewayHarness,
    clone: Clone,
    head: str,
    *,
    repo: str = LUSHLY,
    ref: str = "refs/heads/feat/sec",
    route: str = "lane",
) -> dict[str, Any]:
    upload = gw.upload(route, clone.bundle(head), {"repo": repo})
    assert upload["success"], upload
    return gw.call(
        route,
        "branch-push",
        {"repo": repo, "ref": ref, "head": head, "bundle": upload["data"]["id"]},
    )


def _security_runs(gw: FakeGatewayHarness, head: str) -> list[dict[str, Any]]:
    return [
        run
        for run in gw.world_data().get("checkRuns", {}).get(head, [])
        if run.get("name") == SECURITY_REVIEW
    ]


def _review_runs(gw: FakeGatewayHarness, head: str) -> list[dict[str, Any]]:
    return [
        run
        for run in gw.world_data().get("checkRuns", {}).get(head, [])
        if run.get("name") == REVIEW
    ]


def _branch_and_main(clone: Clone, branch: str = "feat/sec") -> tuple[str, str]:
    clone.switch(branch, "main")
    reviewed = clone.commit("feature.txt", "change\n")
    clone.switch("main")
    main_head = clone.commit("main.txt", "main-move\n")
    clone.switch(branch)
    return reviewed, main_head


# ── scope, ordinary PRs, and direct publication ───────────────────────────


def test_scoped_to_lushly_and_leaves_afd_and_ordinary_prs_unaffected(tmp_path: Path) -> None:
    gw_afd, clone_afd = _harness(tmp_path / "afd", repo=AFD)
    clone_afd.switch("feat/sec", "main")
    head_afd = clone_afd.commit("a.txt", "1\n")
    _on_main(gw_afd, clone_afd, git(clone_afd.repo, "rev-parse", "main"), repo=AFD)
    assert _record(gw_afd, head_afd, [SELF, GENERAL, AUDITOR_PASS], repo=AFD)["success"]
    pushed_afd = _push(gw_afd, clone_afd, head_afd, repo=AFD)
    assert pushed_afd["data"]["checksPublished"] == [{"name": REVIEW, "conclusion": "success"}]
    assert _security_runs(gw_afd, head_afd) == []

    # Ordinary Lushly PR without lushly-security-auditor stays unaffected (no red check).
    gw_lush, clone_lush = _harness(tmp_path / "lush", repo=LUSHLY)
    clone_lush.switch("feat/ordinary", "main")
    head_ord = clone_lush.commit("o.txt", "1\n")
    _on_main(gw_lush, clone_lush, git(clone_lush.repo, "rev-parse", "main"))
    assert _record(gw_lush, head_ord, [SELF, GENERAL], branch="feat/ordinary")["success"]
    pushed_ord = _push(gw_lush, clone_lush, head_ord, ref="refs/heads/feat/ordinary")
    assert pushed_ord["data"]["checksPublished"] == [{"name": REVIEW, "conclusion": "success"}]
    assert _security_runs(gw_lush, head_ord) == []

    # Queue ref push never publishes factory/security-review.
    clone_lush.switch("feat/queued", "main")
    head_q = clone_lush.commit("q.txt", "1\n")
    assert _record(gw_lush, head_q, [SELF, GENERAL, AUDITOR_PASS], branch="feat/queued")["success"]
    pushed_q = _push(
        gw_lush, clone_lush, head_q, ref="refs/factory/queue/feat/queued", route="cell"
    )
    assert pushed_q["success"]
    assert pushed_q["data"]["checksPublished"] == [{"name": REVIEW, "conclusion": "success"}]
    assert _security_runs(gw_lush, head_q) == []


def test_direct_lushly_security_review_publishes_separate_check_with_app_id(tmp_path: Path) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))
    # Case/whitespace normalization matches existing lane_name rules.
    auditor_mixed = {**AUDITOR_PASS, "lane": "  Lushly-Security-Auditor  "}
    assert _record(gw, head, [SELF, GENERAL, auditor_mixed])["success"]
    pushed = _push(gw, clone, head)
    assert pushed["success"]
    assert pushed["data"]["checksPublished"] == [
        {"name": REVIEW, "conclusion": "success"},
        {"name": SECURITY_REVIEW, "conclusion": "success"},
    ]
    sec_runs = _security_runs(gw, head)
    assert len(sec_runs) == 1
    assert sec_runs[0]["conclusion"] == "success"
    assert sec_runs[0]["app"] == BOT
    assert sec_runs[0]["appId"] == APP_ID
    assert _review_runs(gw, head)[-1]["conclusion"] == "success"

    # Same-head retry does not emit duplicate factory/security-review check runs.
    retry = _push(gw, clone, head)
    assert retry["data"]["changed"] is False
    assert retry["data"]["checksPublished"] == []
    assert len(_security_runs(gw, head)) == 1


def test_writer_binding_and_branch_isolation_preserved(tmp_path: Path) -> None:
    gw, clone = _harness(tmp_path, writers_required=True)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))

    # Without writer token, review-record is refused under writers.required=True (#4365).
    refused = _record(gw, head, [SELF, GENERAL, AUDITOR_PASS])
    assert not refused["success"] and refused["error"]["code"] == "WRITER_REQUIRED"

    # Issue a real writer bound to feat/sec via a machine-named foreman token and record with it.
    from botcore.host_tokens import TokenStore

    store = TokenStore(gw.data_dir / "tokens.json")
    foreman_tok, _ = store.issue("foreman", "agent", "foreman@host-a", "test foreman")
    issued = gw.client("foreman", token=foreman_tok).call(
        "writer-issue", {"repo": LUSHLY, "branch": "feat/sec"}
    )
    assert issued["success"], issued
    writer_rec = next(r for r in store.list() if r.id == issued["data"]["id"])
    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS], token=writer_rec)["success"]

    # Pushing the same head on a different branch never gets a green security check.
    wrong_branch = _push(gw, clone, head, ref="refs/heads/feat/other")
    assert wrong_branch["success"]
    assert _security_runs(gw, head) == []

    # Pushing on the matching branch publishes success.
    right_branch = _push(gw, clone, head, ref="refs/heads/feat/sec")
    assert right_branch["success"]
    assert _security_runs(gw, head)[-1]["conclusion"] == "success"


# ── carry rules: clean merge only, nearest record wins ────────────────────


def test_clean_merge_carries_and_nearest_record_blocks_older_pass(tmp_path: Path) -> None:
    gw, clone = _harness(tmp_path)
    reviewed, main1 = _branch_and_main(clone)
    merged1 = clone.merge(main1)
    _on_main(gw, clone, main1)

    assert _record(gw, reviewed, [SELF, GENERAL, AUDITOR_PASS])["success"]
    pushed = _push(gw, clone, merged1)
    assert pushed["data"]["checksPublished"] == [
        {"name": REVIEW, "conclusion": "success"},
        {"name": SECURITY_REVIEW, "conclusion": "success"},
    ]
    run = _security_runs(gw, merged1)[-1]
    assert reviewed in run["summary"] and "clean merge of main" in run["summary"]

    # Record a review on merged1 that drops lushly-security-auditor, then merge main2 -> merged2.
    # Older pass on reviewed MUST NOT override newer incomplete review on merged1.
    assert _record(gw, merged1, [SELF, GENERAL])["success"]
    assert _security_runs(gw, merged1)[-1]["conclusion"] == "failure"
    assert "revoked:" in _security_runs(gw, merged1)[-1]["summary"]

    clone.switch("main")
    main2 = clone.commit("main2.txt", "second\n")
    clone.switch("feat/sec")
    merged2 = clone.merge(main2)
    _on_main(gw, clone, main2)

    pushed2 = _push(gw, clone, merged2)
    assert pushed2["data"]["checksPublished"] == [{"name": REVIEW, "conclusion": "success"}]
    assert _security_runs(gw, merged2) == []


def test_rebase_and_hand_edited_merge_do_not_carry_security_review(tmp_path: Path) -> None:
    gw, clone = _harness(tmp_path)
    reviewed, main1 = _branch_and_main(clone)
    _on_main(gw, clone, main1)
    assert _record(gw, reviewed, [SELF, GENERAL, AUDITOR_PASS])["success"]

    # Hand-edited merge of main carries nothing.
    git(clone.repo, "merge", "-q", "--no-commit", main1)
    (clone.repo / "feature.txt").write_text("tampered\n", encoding="utf-8")
    git(clone.repo, "add", "feature.txt")
    git(clone.repo, "commit", "-q", "--no-edit")
    tampered = git(clone.repo, "rev-parse", "HEAD")
    pushed_tampered = _push(gw, clone, tampered)
    assert pushed_tampered["success"]
    assert _security_runs(gw, tampered) == []

    # Clean rebase onto main carries factory/review (if rebased), but NOT factory/security-review.
    clone.switch("feat/rebased", main1)
    rebased = clone.commit("feature.txt", "change\n")
    assert _record(gw, reviewed, [SELF, GENERAL, AUDITOR_PASS], branch="feat/rebased")["success"]
    pushed_rebased = _push(gw, clone, rebased, ref="refs/heads/feat/rebased")
    assert pushed_rebased["success"]
    assert _security_runs(gw, rebased) == []


# ── reconciliation without another push & transition back to pass ─────────


def test_record_replacement_revokes_direct_and_carried_heads_then_restores_pass(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    direct, main1 = _branch_and_main(clone)
    carried1 = clone.merge(main1)
    _on_main(gw, clone, main1)

    assert _record(gw, direct, [SELF, GENERAL, AUDITOR_PASS])["success"]
    assert _push(gw, clone, direct)["success"]
    assert _push(gw, clone, carried1)["success"]
    assert _security_runs(gw, direct)[-1]["conclusion"] == "success"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "success"

    # Replace direct record losing the security-auditor lane, WITHOUT another push.
    replaced = _record(gw, direct, [SELF, GENERAL])
    assert replaced["success"]
    reconciled_heads = {
        row["head"]: row["conclusion"] for row in replaced["data"]["securityChecksReconciled"]
    }
    assert reconciled_heads == {direct: "failure", carried1: "failure"}
    assert _security_runs(gw, direct)[-1]["conclusion"] == "failure"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "failure"

    # Transition back to a valid pass reconciles both direct and carried heads back to success.
    restored = _record(gw, direct, [SELF, GENERAL, AUDITOR_PASS])
    assert restored["success"]
    restored_heads = {
        row["head"]: row["conclusion"] for row in restored["data"]["securityChecksReconciled"]
    }
    assert restored_heads == {direct: "success", carried1: "success"}
    assert _security_runs(gw, direct)[-1]["conclusion"] == "success"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "success"

    # Replacing with explicit failing security-auditor lane revokes again.
    failed = _record(gw, direct, [SELF, GENERAL, AUDITOR_FAIL])
    assert failed["success"]
    assert _security_runs(gw, direct)[-1]["conclusion"] == "failure"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "failure"


# ── stale/out-of-order publication & overlapping updates ──────────────────


def test_overlapping_and_out_of_order_publication_never_leaves_stale_green_latest(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))
    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS])["success"]

    # Intercept create_check_run: while gen 1 (success) is in flight, stage gen 2 (revocation).
    real_create = gw.raw_github.create_check_run
    injected = {"done": False}

    def overlapping_create(repo: str, sha: str, run: dict[str, Any]) -> None:
        real_create(repo, sha, run)
        if (
            not injected["done"]
            and run.get("name") == SECURITY_REVIEW
            and run.get("conclusion") == "success"
        ):
            injected["done"] = True
            # Simulate overlapping revocation written to state while gen 1 call was in flight.
            tracked = dict(gw.state.get("securityReviews", {}))
            key = f"{repo.lower()}@{sha}@feat/sec"
            seq = int(gw.state.get("securityReviewSeq", 0)) + 1
            gw.state.put("securityReviewSeq", seq)
            tracked[key] = {
                **tracked[key],
                "desiredConclusion": "failure",
                "desiredSummary": "revoked: overlapping failure",
                "desiredGeneration": seq,
                "pending": True,
            }
            gw.state.put("securityReviews", tracked)

    gw.raw_github.create_check_run = overlapping_create  # type: ignore[method-assign]
    pushed = _push(gw, clone, head)
    assert pushed["success"]
    assert injected["done"] is True
    # Latest check run on GitHub MUST be the newer failure (gen 2), not the stale green (gen 1).
    runs = _security_runs(gw, head)
    assert len(runs) == 2
    assert runs[0]["conclusion"] == "success"
    assert runs[-1]["conclusion"] == "failure"
    assert "overlapping failure" in runs[-1]["summary"]

    # A stale publisher holding expected_generation=1 after gen 2 is staged publishes nothing.
    gateway = Gateway(gw.github, gw.config, gw.state, "owner")
    stale_pub, err = sync_security_review_entry(
        gateway, LUSHLY, head, expected_generation=1, republish_if_superseded=False
    )
    assert stale_pub is None and err is None
    assert len(_security_runs(gw, head)) == 2


# ── partial API errors, failed-refresh admission refusal, restart recovery ─


def test_partial_api_error_blocks_stale_green_admission_and_recovers_on_restart(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    direct, main1 = _branch_and_main(clone)
    carried1 = clone.merge(main1)
    clone.switch("main")
    main2 = clone.commit("main2.txt", "second\n")
    clone.switch("feat/sec")
    carried2 = clone.merge(main2)
    _on_main(gw, clone, main2)

    assert _record(gw, direct, [SELF, GENERAL, AUDITOR_PASS])["success"]
    assert _push(gw, clone, direct)["success"]
    assert _push(gw, clone, carried1)["success"]
    assert _push(gw, clone, carried2)["success"]

    # Open a PR at carried1 and validate it so pr-merge reaches security-review admission.
    pr = gw.call(
        "lane",
        "pr-open",
        {"repo": LUSHLY, "branch": "feat/sec", "title": "gate", "body": "change", "closes": []},
    )
    assert pr["success"], pr
    pr_number = pr["data"]["number"]
    # Point PR head at carried1 (simulating PR whose head is carried1 while carried2 also exists).
    with gw.raw_github._write(LUSHLY) as data:
        for pull in data["pullRequests"]:
            if pull["number"] == pr_number:
                pull["head"] = carried1
                pull["mergeable"] = "MERGEABLE"
    assert gw.call(
        "lane",
        "verification-record",
        {"repo": LUSHLY, "head": carried1, "result": "passed", "summary": "ok"},
    )["success"]

    # Inject transient GitHub outage ONLY on carried1 during revocation of direct.
    real_create = gw.raw_github.create_check_run
    outage_active = {"on": True}

    def flaky_create(repo: str, sha: str, run: dict[str, Any]) -> None:
        if outage_active["on"] and sha == carried1 and run.get("name") == SECURITY_REVIEW:
            raise GitHubUnavailable("503 during revocation")
        real_create(repo, sha, run)

    gw.raw_github.create_check_run = flaky_create  # type: ignore[method-assign]
    revoked = _record(gw, direct, [SELF, GENERAL])
    assert revoked["success"]
    # Partial error on carried1 did NOT prevent direct and carried2 from being revoked!
    reconciled_map = {
        r["head"]: r["conclusion"] for r in revoked["data"]["securityChecksReconciled"]
    }
    assert reconciled_map == {direct: "failure", carried2: "failure"}
    assert [p["head"] for p in revoked["data"]["securityChecksPending"]] == [carried1]
    assert _security_runs(gw, direct)[-1]["conclusion"] == "failure"
    assert _security_runs(gw, carried2)[-1]["conclusion"] == "failure"
    # GitHub STILL shows the stale green check on carried1 after the failed refresh!
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "success"

    # Gateway admission MUST refuse pr-merge on carried1 despite the stale green check on GitHub!
    merged = gw.call(
        "lane",
        "pr-merge",
        {"repo": LUSHLY, "number": pr_number, "head": carried1, "cancel": False},
    )
    assert not merged["success"]
    assert merged["error"]["code"] == "SECURITY_REVIEW_NOT_PASSED"
    assert merged["error"]["details"]["pending"] is True

    # Consumer evaluator ALSO refuses the stale green check when given the pending gateway state.
    pending_entry = gw.state.get("securityReviews", {})[f"{LUSHLY.lower()}@{carried1}@feat/sec"]
    consumer_verdict = evaluate_security_review_checks(
        _security_runs(gw, carried1),
        expected_app=BOT,
        expected_app_id=APP_ID,
        expected_branch="feat/sec",
        gateway_state=pending_entry,
    )
    assert consumer_verdict["authorized"] is False
    assert consumer_verdict["state"] == "pending"

    # Simulate gateway restart once GitHub recovers: startup recovery replays carried1's revocation.
    outage_active["on"] = False
    fresh_github = FakeGitHub(gw.github_file, bot=BOT, app_id=APP_ID)
    build_gateway_app(gw.data_dir, gw.config, fresh_github)
    reloaded_state = GatewayState(gw.data_dir)
    recovered_entry = reloaded_state.get("securityReviews", {})[
        f"{LUSHLY.lower()}@{carried1}@feat/sec"
    ]
    assert recovered_entry["pending"] is False
    assert recovered_entry["publishedConclusion"] == "failure"
    gw.raw_github.refresh()
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "failure"

    # Even directly calling reconcile_pending_security_reviews is idempotent after recovery.
    rec_gw = Gateway(
        fresh_github,
        gw.config,
        reloaded_state,
        "owner",
        merged_from=lambda r, h, f: mirror_merged_from(gw.data_dir, r, h, f),
    )
    again = reconcile_pending_security_reviews(rec_gw)
    assert again == {"reconciled": [], "pending": []}


# ── fail-closed trusted-consumer evaluator ────────────────────────────────


def test_consumer_evaluator_fails_closed_and_ignores_spoofed_evidence() -> None:
    # Missing check never proves review; free-text summary on factory/review never counts.
    assert (
        evaluate_security_review_checks(
            [
                {
                    "id": 1,
                    "name": REVIEW,
                    "app": BOT,
                    "appId": APP_ID,
                    "status": "completed",
                    "conclusion": "success",
                    "summary": "lushly-security-auditor passed",
                }
            ],
            expected_app=BOT,
            expected_app_id=APP_ID,
        )["state"]
        == "missing"
    )

    # Another App or wrong App ID never counts.
    assert (
        evaluate_security_review_checks(
            [
                {
                    "id": 1,
                    "name": SECURITY_REVIEW,
                    "app": "other-bot[bot]",
                    "appId": 999,
                    "status": "completed",
                    "conclusion": "success",
                },
                {
                    "id": 2,
                    "name": SECURITY_REVIEW,
                    "app": BOT,
                    "appId": 999,
                    "status": "completed",
                    "conclusion": "success",
                },
            ],
            expected_app=BOT,
            expected_app_id=APP_ID,
        )["state"]
        == "missing"
    )

    # Pending check fails closed.
    assert (
        evaluate_security_review_checks(
            [
                {
                    "id": 1,
                    "name": SECURITY_REVIEW,
                    "app": BOT,
                    "appId": APP_ID,
                    "status": "completed",
                    "conclusion": "success",
                    "externalId": f"{SECURITY_REVIEW}:b:1",
                },
                {
                    "id": 2,
                    "name": SECURITY_REVIEW,
                    "app": BOT,
                    "appId": APP_ID,
                    "status": "in_progress",
                    "conclusion": None,
                    "externalId": f"{SECURITY_REVIEW}:b:2",
                },
            ],
            expected_app=BOT,
            expected_app_id=APP_ID,
        )["state"]
        == "pending"
    )

    # Conflicting runs at the same latest generation fail closed.
    assert (
        evaluate_security_review_checks(
            [
                {
                    "id": 1,
                    "name": SECURITY_REVIEW,
                    "app": BOT,
                    "appId": APP_ID,
                    "status": "completed",
                    "conclusion": "success",
                    "externalId": f"{SECURITY_REVIEW}:b:3",
                },
                {
                    "id": 2,
                    "name": SECURITY_REVIEW,
                    "app": BOT,
                    "appId": APP_ID,
                    "status": "completed",
                    "conclusion": "failure",
                    "externalId": f"{SECURITY_REVIEW}:b:3",
                },
            ],
            expected_app=BOT,
            expected_app_id=APP_ID,
        )["state"]
        == "conflicting"
    )

    # Unreadable payload fails closed.
    assert (
        evaluate_security_review_checks(None, expected_app=BOT, expected_app_id=APP_ID)["state"]
        == "unreadable"
    )
    assert (
        evaluate_security_review_checks(["bad"], expected_app=BOT, expected_app_id=APP_ID)["state"]
        == "unreadable"
    )

    # Revocation (gen 2 failure after gen 1 success) fails closed.
    revoked = evaluate_security_review_checks(
        [
            {
                "id": 1,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
                "externalId": f"{SECURITY_REVIEW}:b:1",
            },
            {
                "id": 2,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "failure",
                "externalId": f"{SECURITY_REVIEW}:b:2",
            },
        ],
        expected_app=BOT,
        expected_app_id=APP_ID,
    )
    assert revoked["authorized"] is False and revoked["state"] == "failed"

    # Restored pass (gen 3 success) authorizes.
    passed = evaluate_security_review_checks(
        [
            {
                "id": 1,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
                "externalId": f"{SECURITY_REVIEW}:b:1",
            },
            {
                "id": 2,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "failure",
                "externalId": f"{SECURITY_REVIEW}:b:2",
            },
            {
                "id": 3,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
                "externalId": f"{SECURITY_REVIEW}:b:3",
            },
        ],
        expected_app=BOT,
        expected_app_id=APP_ID,
    )
    assert passed == {
        "authorized": True,
        "state": "passed",
        "conclusion": "success",
        "branch": "b",
        "generation": 3,
    }


def test_sibling_pr_same_sha_cannot_reuse_or_revoke_other_branch_review(tmp_path: Path) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))

    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS], branch="feat/sec")["success"]
    assert _push(gw, clone, head, ref="refs/heads/feat/sec")["success"]
    assert len(_security_runs(gw, head)) == 1
    assert _security_runs(gw, head)[0]["conclusion"] == "success"

    # Pushing the SAME commit SHA to an unrelated branch MUST NOT overwrite feat/sec's entry or
    # publish a failure check revoking feat/sec's valid security review.
    sibling_push = _push(gw, clone, head, ref="refs/heads/feat/other")
    assert sibling_push["success"]
    assert len(_security_runs(gw, head)) == 1
    assert _security_runs(gw, head)[0]["conclusion"] == "success"

    # Open sibling PR on feat/other AND original PR on feat/sec pointing at the exact same SHA.
    pr_sec = gw.call(
        "lane",
        "pr-open",
        {"repo": LUSHLY, "branch": "feat/sec", "title": "sec", "body": "change", "closes": []},
    )
    pr_other = gw.call(
        "lane",
        "pr-open",
        {"repo": LUSHLY, "branch": "feat/other", "title": "other", "body": "change", "closes": []},
    )
    assert pr_sec["success"] and pr_other["success"]
    with gw.raw_github._write(LUSHLY) as data:
        for pull in data["pullRequests"]:
            pull["head"] = head
            pull["mergeable"] = "MERGEABLE"
    assert gw.call(
        "lane",
        "verification-record",
        {"repo": LUSHLY, "head": head, "result": "passed", "summary": "ok"},
    )["success"]

    # Consumer evaluator refuses feat/other because externalId belongs to feat/sec.
    other_verdict = evaluate_security_review_checks(
        _security_runs(gw, head),
        expected_app=BOT,
        expected_app_id=APP_ID,
        expected_branch="feat/other",
    )
    assert other_verdict["authorized"] is False
    assert other_verdict["state"] == "missing"

    # Gateway pr-merge refuses sibling PR feat/other at the same SHA.
    merged_other = gw.call(
        "lane",
        "pr-merge",
        {"repo": LUSHLY, "number": pr_other["data"]["number"], "head": head, "cancel": False},
    )
    assert not merged_other["success"]
    assert merged_other["error"]["code"] == "SECURITY_REVIEW_NOT_PASSED"

    # Original branch feat/sec is still intact and admitted.
    merged_sec = gw.call(
        "lane",
        "pr-merge",
        {"repo": LUSHLY, "number": pr_sec["data"]["number"], "head": head, "cancel": False},
    )
    assert merged_sec["success"], merged_sec


def test_explicit_passing_auditor_record_without_tracking_requires_check_run(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))

    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS], branch="feat/sec")["success"]
    # Simulate a branch ref pushed and PR opened before security-review tracking or check exists.
    with gw.raw_github._write(LUSHLY) as data:
        data.setdefault("refs", {})["refs/heads/feat/sec"] = head
    pr = gw.call(
        "lane",
        "pr-open",
        {"repo": LUSHLY, "branch": "feat/sec", "title": "sec", "body": "change", "closes": []},
    )
    assert pr["success"], pr
    with gw.raw_github._write(LUSHLY) as data:
        for pull in data["pullRequests"]:
            if pull["number"] == pr["data"]["number"]:
                pull["head"] = head
                pull["mergeable"] = "MERGEABLE"
    assert gw.call(
        "lane",
        "verification-record",
        {"repo": LUSHLY, "head": head, "result": "passed", "summary": "ok"},
    )["success"]
    assert gw.state.get("securityReviews", {}) == {}
    assert _security_runs(gw, head) == []

    merged = gw.call(
        "lane",
        "pr-merge",
        {"repo": LUSHLY, "number": pr["data"]["number"], "head": head, "cancel": False},
    )
    assert not merged["success"]
    assert merged["error"]["code"] == "SECURITY_REVIEW_NOT_PASSED"
    assert merged["error"]["details"]["state"] == "missing"


def test_crash_between_review_record_and_head_staging_recovers_on_restart(
    tmp_path: Path, monkeypatch: Any
) -> None:
    from botcore_factory.gateway import service_security_reviews as ssr

    gw, clone = _harness(tmp_path)
    direct, main1 = _branch_and_main(clone)
    carried1 = clone.merge(main1)
    _on_main(gw, clone, main1)

    assert _record(gw, direct, [SELF, GENERAL, AUDITOR_PASS])["success"]
    assert _push(gw, clone, direct)["success"]
    assert _push(gw, clone, carried1)["success"]
    assert _security_runs(gw, direct)[-1]["conclusion"] == "success"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "success"

    # Simulate a crash immediately after review_record atomically persists the replacement record
    # and durable reconciliation request, BEFORE reconcile_on_review_record stages any head.
    monkeypatch.setattr(
        ssr,
        "reconcile_on_review_record",
        lambda *_a, **_kw: {"reconciled": [], "pending": []},
    )
    assert _record(gw, direct, [SELF, GENERAL])["success"]
    # Both tracked head entries are still clean (pending=False), but the durable queue holds the
    # reconciliation request persisted atomically with the replacement review.
    reloaded = GatewayState(gw.data_dir)
    assert reloaded.get("securityReviewReconcileQueue", {})
    assert (
        reloaded.get("securityReviews", {})[f"{LUSHLY.lower()}@{direct}@feat/sec"]["pending"]
        is False
    )
    assert (
        reloaded.get("securityReviews", {})[f"{LUSHLY.lower()}@{carried1}@feat/sec"]["pending"]
        is False
    )

    # Restore normal reconciliation and simulate gateway restart: startup recovery drains the
    # durable queue, stages both heads, publishes failure checks, and clears the queue.
    monkeypatch.undo()
    fresh_github = FakeGitHub(gw.github_file, bot=BOT, app_id=APP_ID)
    build_gateway_app(gw.data_dir, gw.config, fresh_github)
    recovered = GatewayState(gw.data_dir)
    assert recovered.get("securityReviewReconcileQueue", {}) == {}
    gw.raw_github.refresh()
    assert _security_runs(gw, direct)[-1]["conclusion"] == "failure"
    assert _security_runs(gw, carried1)[-1]["conclusion"] == "failure"


def test_github_merge_queue_refs_excluded_from_publication_and_reconciliation(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))

    queue_branch = "gh-readonly-queue/main/pr-42-deadbeef"
    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS], branch=queue_branch)["success"]
    pushed = _push(gw, clone, head, ref=f"refs/heads/{queue_branch}")
    assert pushed["success"]
    assert _security_runs(gw, head) == []
    assert gw.state.get("securityReviews", {}) == {}

    # Same-head reconcile on a GitHub merge-group ref also publishes nothing.
    pushed_again = _push(gw, clone, head, ref=f"refs/heads/{queue_branch}")
    assert pushed_again["success"]
    assert _security_runs(gw, head) == []
    assert gw.state.get("securityReviews", {}) == {}


def test_consumer_evaluator_rejects_missing_generation_unorderable_failure_and_stale_gen() -> None:
    # Green check without externalId generation fails closed.
    no_gen = evaluate_security_review_checks(
        [
            {
                "id": 1,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
            }
        ],
        expected_app=BOT,
        expected_app_id=APP_ID,
        expected_branch="feat/sec",
    )
    assert no_gen["authorized"] is False and no_gen["state"] == "unreadable"

    # A newer failure with unreadable provenance MUST NOT be outranked by an older parseable green.
    unorderable = evaluate_security_review_checks(
        [
            {
                "id": 1,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
                "externalId": f"{SECURITY_REVIEW}:feat/sec:1",
            },
            {
                "id": 2,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "failure",
                "externalId": "corrupt-external-id",
            },
        ],
        expected_app=BOT,
        expected_app_id=APP_ID,
        expected_branch="feat/sec",
    )
    assert unorderable["authorized"] is False and unorderable["state"] == "unreadable"

    # Mismatched expected_generation fails closed as stale.
    stale = evaluate_security_review_checks(
        [
            {
                "id": 1,
                "name": SECURITY_REVIEW,
                "app": BOT,
                "appId": APP_ID,
                "status": "completed",
                "conclusion": "success",
                "externalId": f"{SECURITY_REVIEW}:feat/sec:1",
            }
        ],
        expected_app=BOT,
        expected_app_id=APP_ID,
        expected_branch="feat/sec",
        expected_generation=2,
    )
    assert stale["authorized"] is False and stale["state"] == "stale"


def test_same_head_reconcile_republishes_when_existing_check_lacks_app_id(
    tmp_path: Path,
) -> None:
    gw, clone = _harness(tmp_path)
    clone.switch("feat/sec", "main")
    head = clone.commit("gate.txt", "change\n")
    _on_main(gw, clone, git(clone.repo, "rev-parse", "main"))

    assert _record(gw, head, [SELF, GENERAL, AUDITOR_PASS])["success"]
    assert _push(gw, clone, head)["success"]
    assert len(_security_runs(gw, head)) == 1

    # Strip appId from the existing check run on GitHub to simulate an unverifiable run.
    with gw.raw_github._write(LUSHLY) as data:
        for run in data["checkRuns"][head]:
            if run.get("name") == SECURITY_REVIEW:
                run.pop("appId", None)

    # Same-head reconcile must NOT short-circuit when the consumer evaluator rejects missing appId.
    retry = _push(gw, clone, head)
    assert retry["success"]
    assert {"name": SECURITY_REVIEW, "conclusion": "success"} in retry["data"]["checksPublished"]
    assert _security_runs(gw, head)[-1]["appId"] == APP_ID
