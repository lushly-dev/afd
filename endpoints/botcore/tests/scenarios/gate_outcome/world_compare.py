"""The invented world of Scenario 09 (`compare-two-periods`): two adjacent 14-day periods
(28 days total ending on `NOW`) showing how work mix, authoring models, findings, and check
catches per 100 changes move side by side.

Current fortnight (`days=14, ending_days_ago=0`, 2026-02-27..2026-03-12):
- 60 merged PRs (#201..#260) on `origin/main`: 30 `feat`, 20 `fix`, 10 `docs`.
- Review findings: 22 valid findings across the 60 merged PRs.
- Authoring models in `skill-usage`: 30 PRs attributed to `model-b`, 6 `mixed` (3 multi-session,
  3 model-switched), 24 `unknown` (12 no session, 6 repair-only `opened: false`, 6 no model) ->
  `attributed_share: 0.5`.
- `beds.yml / test / pnpm test:beds` on `pull_request`: 120 runs across 52 distinct PRs
  (#201..#252), 2 failed (PR #201 `confirmed-catch` + `review-reported`; PR #202 `repeat-passed`),
  `catches: {confirmed: 1, likely: 0}`, `catches_per_100_changes: 1.9`,
  `review: {review-reported: 1, review-missed: 0, not-reviewed: 0}`.

Previous fortnight (`days=14, compare_ending_days_ago=14`, 2026-02-13..2026-02-26):
- 44 merged PRs (#101..#144) on `origin/main`: 14 `feat`, 24 `fix`, 6 `docs`.
- Review findings: 31 valid findings across the 44 merged PRs.
- Authoring models in `skill-usage`: 33 PRs attributed to `model-a`, 11 `unknown` ->
  `attributed_share: 0.75`.
- `beds.yml / test / pnpm test:beds` on `pull_request`: 96 runs across 40 distinct PRs
  (#101..#140), 9 failed (PR #101 `confirmed-catch` + `review-reported`; PRs #102..#104
  `confirmed-catch` + `review-missed`; PRs #105..#106 `likely-catch` + `not-reviewed`;
  PRs #107..#109 `repeat-passed`), `catches: {confirmed: 4, likely: 2}`,
  `catches_per_100_changes: 15`, `review: {review-reported: 1, review-missed: 3, not-reviewed: 2}`.
"""

from __future__ import annotations

import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

from world import ARCHITECTURE, NOW, REPO, at, iso
from world_pairs import (
    BEDS_PATHS,
    RUNNER_HEADER,
    _add_ci_run,
    _commit_on,
    _git_out,
    _review_body,
    _verify_run,
    _write_files,
)

_NAMED_FAIL_LOG = RUNNER_HEADER + "2026-03-01T00:00:05Z ✖ calc keeps sum (3.0ms)\n"
_NAMED_PASS_LOG = RUNNER_HEADER + "2026-03-01T00:00:05Z ✔ calc keeps sum (3.0ms)\n"
_UNNAMED_FAIL_LOG = (
    RUNNER_HEADER + "2026-03-01T00:00:05Z Error: Process completed with exit code 1.\n"
)


def _commit_dated(
    repo: Path, git: list[str], files: dict[str, str], message: str, when: datetime
) -> tuple[str, str]:
    _write_files(repo, files)
    _git_out(git, "add", "-A")
    stamped = at(when)
    subprocess.run(  # noqa: S603 - fixed git args in temp repo
        [*git, "commit", "-q", "--allow-empty", "-m", message],
        check=True,
        capture_output=True,
        env={**os.environ, "GIT_AUTHOR_DATE": stamped, "GIT_COMMITTER_DATE": stamped},
    )
    return _git_out(git, "rev-parse", "HEAD"), _git_out(git, "rev-parse", "HEAD^{tree}")


def _finding(fid: str, file_path: str = "packages/beds/src/calc.ts") -> dict:
    return {
        "id": fid,
        "pass": 1,
        "label": "blocker",
        "class": "logic",
        "file": file_path,
        "lines": "1",
        "disposition": "valid",
        "decision": "no-check",
        "reason": "one-off",
    }


def _session(
    sid: str,
    pr: int,
    *,
    model: str | None = None,
    opened: bool = True,
    linked_at: datetime,
) -> dict:
    entry: dict = {
        "root": sid,
        "parent": None,
        "agent": "main",
        "harness": "claude",
        "project": REPO,
        "created_at": iso(linked_at - timedelta(minutes=20)),
        "updated_at": iso(linked_at),
        "pull_requests": [{"ref": f"{REPO}#{pr}", "linked_at": iso(linked_at), "opened": opened}],
        "machine": "bench",
    }
    if model is not None:
        entry["models"] = [model]
    return entry


def _prepare_09(repo: Path, git: list[str]) -> dict:  # noqa: C901, PLR0912, PLR0915
    base_time = datetime(2026, 2, 1, 10, 0, tzinfo=UTC)
    base_files = {
        ".github/workflows/beds.yml": BEDS_PATHS,
        "architecture.json": ARCHITECTURE,
        "packages/beds/package.json": '{"name": "beds"}\n',
        "endpoints/shed/package.json": '{"name": "shed"}\n',
        "packages/beds/src/calc.ts": (
            "export function calc(a: number, b: number) { return a + b; }\n"
        ),
        "packages/beds/test/calc.test.js": (
            "import test from 'node:test';\n"
            "import assert from 'node:assert/strict';\n"
            "test('calc keeps sum', () => {\n"
            "  assert.equal(3, 3);\n"
            "});\n"
        ),
        "docs/guide.md": "# Beds guide\n",
    }
    base_sha, base_tree = _commit_dated(repo, git, base_files, "chore: seed beds", base_time)

    # Branch commit pairs for the 7 catch streaks (1 in `now`: #201; 6 in `before`: #101..#106).
    catch_commits: dict[int, tuple[str, str, str, str]] = {}
    for idx, pr in enumerate((101, 102, 103, 104, 105, 106, 201), start=1):
        fail_src = f"export function calc(a: number, b: number) {{ return a - {idx}; }}\n"
        fail_sha, fail_tree = _commit_on(
            repo,
            git,
            base_sha,
            {"packages/beds/src/calc.ts": fail_src},
            f"wip: broken calc for #{pr}",
        )
        pass_src = (
            f"export function calc(a: number, b: number) {{ return a + b + {idx} - {idx}; }}\n"
        )
        pass_sha, pass_tree = _commit_on(
            repo,
            git,
            fail_sha,
            {"packages/beds/src/calc.ts": pass_src},
            f"fix: restore calc for #{pr}",
        )
        catch_commits[pr] = (fail_sha, fail_tree, pass_sha, pass_tree)

    # Return to main tip to build chronological first-parent history across both fortnights.
    _git_out(git, "checkout", "-q", "HEAD", "-B", "main")
    _git_out(git, "reset", "-q", "--hard", base_sha)

    before_start = datetime(2026, 2, 13, 1, 0, tzinfo=UTC)
    now_start = datetime(2026, 2, 27, 1, 0, tzinfo=UTC)

    before_types = ["feat"] * 14 + ["fix"] * 24 + ["docs"] * 6  # 44 commits (#101..#144)
    now_types = ["feat"] * 30 + ["fix"] * 20 + ["docs"] * 10  # 60 commits (#201..#260)

    pr_merged_at: dict[int, datetime] = {}
    pr_tip_tree: dict[int, str] = {}
    pr_tip_sha: dict[int, str] = {}

    for i, ctype in enumerate(before_types):
        pr = 101 + i
        when = before_start + timedelta(hours=7 * i)
        if ctype == "docs":
            files = {"docs/guide.md": f"# Beds guide\n\nUpdate {pr}.\n"}
        elif i % 3 == 0:
            files = {"endpoints/shed/src/item.ts": f"export const shedItem = {pr};\n"}
        else:
            files = {"packages/beds/src/mod.ts": f"export const bedMod = {pr};\n"}
        sha, tree = _commit_dated(repo, git, files, f"{ctype}: change {pr} (#{pr})", when)
        pr_merged_at[pr] = when
        pr_tip_sha[pr] = sha
        pr_tip_tree[pr] = tree

    for i, ctype in enumerate(now_types):
        pr = 201 + i
        when = now_start + timedelta(hours=5 * i)
        if ctype == "docs":
            files = {"docs/guide.md": f"# Beds guide\n\nUpdate {pr}.\n"}
        elif i % 4 == 0:
            files = {"endpoints/shed/src/item.ts": f"export const shedItem = {pr};\n"}
        else:
            files = {"packages/beds/src/mod.ts": f"export const bedMod = {pr};\n"}
        sha, tree = _commit_dated(repo, git, files, f"{ctype}: change {pr} (#{pr})", when)
        pr_merged_at[pr] = when
        pr_tip_sha[pr] = sha
        pr_tip_tree[pr] = tree

    _git_out(git, "update-ref", "refs/remotes/origin/main", "HEAD")

    # Build pull_list with Review sections:
    # - Before (#101..#144): 44 reviewed PRs, 31 valid findings total:
    #   - #101: Pass 1 reads fail_tree_101, reports 1 valid logic finding on calc.ts
    #   - #102..#104: Pass 1 reads fail_tree_10k with 0 findings on calc.ts (review-missed x3)
    #   - #105..#106: Pass 1 reads pass_tree_10k (not-reviewed x2), 1 finding each on mod.ts
    #   - #107..#134: 28 PRs each with 1 valid finding on mod.ts -> 1 + 0 + 2 + 28 = 31 valid
    #   - #135..#144: 10 PRs with 0 findings.
    # - Now (#201..#260): 60 reviewed PRs, 22 valid findings total:
    #   - #201: Pass 1 reads fail_tree_201, reports 1 valid logic finding on calc.ts
    #   - #202..#222: 21 PRs each with 1 valid finding on mod.ts -> 1 + 21 = 22 valid
    #   - #223..#260: 38 PRs with 0 findings.
    pull_list: list[dict] = []
    pulls_gql: dict[str, list[int]] = {}
    for pr in [*range(101, 145), *range(201, 261)]:
        merged_at = pr_merged_at[pr]
        pulls_gql[str(pr)] = []
        if pr in (101, 201):
            _, fail_tree, _, _ = catch_commits[pr]
            body = _review_body(
                [(1, "model-a", fail_tree)], [_finding("1", "packages/beds/src/calc.ts")]
            )
        elif pr in (102, 103, 104):
            _, fail_tree, _, _ = catch_commits[pr]
            body = _review_body([(1, "model-a", fail_tree)], [])
        elif pr in (105, 106):
            _, _, _, pass_tree = catch_commits[pr]
            body = _review_body(
                [(1, "model-a", pass_tree)], [_finding("1", "packages/beds/src/mod.ts")]
            )
        elif (107 <= pr <= 134) or (202 <= pr <= 222):
            body = _review_body(
                [(1, "model-a", pr_tip_tree[pr])], [_finding("1", "packages/beds/src/mod.ts")]
            )
        else:
            body = _review_body([(1, "model-a", pr_tip_tree[pr])], [])
        pull_list.append(
            {
                "number": pr,
                "state": "closed",
                "merged_at": iso(merged_at),
                "updated_at": iso(merged_at + timedelta(minutes=2)),
                "body": body,
            }
        )

    # Build GitHub Actions runs for `beds.yml / test / pnpm test:beds` on `pull_request`:
    gh: dict = {
        "runs": [],
        "attempts": {},
        "jobs": {},
        "logs": {},
        "pull_list": pull_list,
        "pulls": pulls_gql,
        "issues": {},
    }
    next_run = 8000
    next_job = 80000

    def add_run(
        pr: int, conclusion: str, created: datetime, head: str, log: str | None = None
    ) -> None:
        nonlocal next_run, next_job
        next_run += 1
        next_job += 1
        _add_ci_run(
            gh,
            run_id=next_run,
            job_id=next_job,
            workflow="beds.yml",
            wf_name="Beds",
            job_name="test",
            step_name="Run pnpm test:beds",
            conclusion=conclusion,
            created=created,
            head=head,
            base=base_sha,
            pr=pr,
            log=log,
            seconds=60,
        )

    # Previous fortnight (`before`): 96 runs across 40 PRs (#101..#140), 9 failed.
    # - #101..#104: confirmed-catch (4)
    for pr in (101, 102, 103, 104):
        fail_sha, _, pass_sha, _ = catch_commits[pr]
        t = pr_merged_at[pr] - timedelta(minutes=30)
        add_run(pr, "failure", t, fail_sha, log=_NAMED_FAIL_LOG)
        add_run(pr, "success", t + timedelta(minutes=10), pass_sha, log=_NAMED_PASS_LOG)
    # - #105..#106: likely-catch (2, unnamed failure log)
    for pr in (105, 106):
        fail_sha, _, pass_sha, _ = catch_commits[pr]
        t = pr_merged_at[pr] - timedelta(minutes=30)
        add_run(pr, "failure", t, fail_sha, log=_UNNAMED_FAIL_LOG)
        add_run(pr, "success", t + timedelta(minutes=10), pass_sha)
    # - #107..#109: repeat-passed (3, same commit fails then passes -> not catches)
    for pr in (107, 108, 109):
        t = pr_merged_at[pr] - timedelta(minutes=30)
        add_run(pr, "failure", t, pr_tip_sha[pr], log=_UNNAMED_FAIL_LOG)
        add_run(pr, "success", t + timedelta(minutes=10), pr_tip_sha[pr])
    # - #110..#140: 31 passing PRs -> 78 runs (16x3 + 15x2 = 78; total = 18 + 78 = 96)
    for idx, pr in enumerate(range(110, 141)):
        count = 3 if idx < 16 else 2
        t = pr_merged_at[pr] - timedelta(minutes=40)
        for k in range(count):
            add_run(pr, "success", t + timedelta(minutes=5 * k), pr_tip_sha[pr])

    # Current fortnight (`now`): 120 runs across 52 PRs (#201..#252), 2 failed.
    # - #201: confirmed-catch + review-reported (1)
    fail_sha, _, pass_sha, _ = catch_commits[201]
    t = pr_merged_at[201] - timedelta(minutes=30)
    add_run(201, "failure", t, fail_sha, log=_NAMED_FAIL_LOG)
    add_run(201, "success", t + timedelta(minutes=10), pass_sha, log=_NAMED_PASS_LOG)
    # - #202: repeat-passed (1)
    t = pr_merged_at[202] - timedelta(minutes=30)
    add_run(202, "failure", t, pr_tip_sha[202], log=_UNNAMED_FAIL_LOG)
    add_run(202, "success", t + timedelta(minutes=10), pr_tip_sha[202])
    # - #203..#252: 50 passing PRs -> 116 runs (16x3 + 34x2 = 116; total = 4 + 116 = 120)
    for idx, pr in enumerate(range(203, 253)):
        count = 3 if idx < 16 else 2
        t = pr_merged_at[pr] - timedelta(minutes=40)
        for k in range(count):
            add_run(pr, "success", t + timedelta(minutes=5 * k), pr_tip_sha[pr])

    # Minimal local verify run so `runs` source is `read`.
    verify = _verify_run(
        901,
        NOW - timedelta(hours=2),
        tree=base_tree,
        head=base_sha,
        base=base_sha,
        branch="feature/local-check",
        result="passed",
    )

    # Skill-usage record for authoring-model attribution:
    # - Before (#101..#144): 33 attributed to `model-a` (#101..#133), 11 unknown (#134..#144).
    # - Now (#201..#260): 30 attributed to `model-b` (#201..#230), 6 mixed (#231..#236:
    #   3 multi-session + 3 model-switched), 24 unknown (#237..#260: 12 no session,
    #   6 repair-only `opened: false`, 6 no model).
    sessions: dict[str, dict] = {}
    events: list[dict] = []
    for pr in range(101, 134):
        sid = f"s-before-{pr}"
        sessions[sid] = _session(
            sid, pr, model="model-a", linked_at=pr_merged_at[pr] - timedelta(hours=1)
        )
    for pr in range(201, 231):
        sid = f"s-now-{pr}"
        sessions[sid] = _session(
            sid, pr, model="model-b", linked_at=pr_merged_at[pr] - timedelta(hours=1)
        )
    for pr in range(231, 234):  # 3 multi-session mixed
        t_link = pr_merged_at[pr] - timedelta(hours=1)
        sessions[f"s-mix1-{pr}"] = _session(f"s-mix1-{pr}", pr, model="model-b", linked_at=t_link)
        sessions[f"s-mix2-{pr}"] = _session(f"s-mix2-{pr}", pr, model="model-b", linked_at=t_link)
    for pr in range(234, 237):  # 3 single-session model-switched mixed
        sid = f"s-switch-{pr}"
        t_link = pr_merged_at[pr] - timedelta(hours=1)
        sessions[sid] = _session(sid, pr, model="model-b", linked_at=t_link)
        events.append(
            {
                "id": f"t3:afd@{pr}",
                "at": iso(t_link - timedelta(minutes=10)),
                "skill": "afd",
                "path": "skill_tool",
                "harness": "claude",
                "source": "t3-code",
                "thread": sid,
                "root": sid,
                "agent": "main",
                "project": REPO,
                "machine": "bench",
                "model": "model-a",
                "native": None,
            }
        )
    for pr in range(237, 243):  # 6 repair-only (`opened: false`) -> unknown
        sid = f"s-repair-{pr}"
        sessions[sid] = _session(
            sid, pr, model="model-b", opened=False, linked_at=pr_merged_at[pr] - timedelta(hours=1)
        )
    for pr in range(243, 249):  # 6 opened but no model -> unknown
        sid = f"s-nomodel-{pr}"
        sessions[sid] = _session(
            sid, pr, model=None, linked_at=pr_merged_at[pr] - timedelta(hours=1)
        )

    return {
        "github": {"now": iso(NOW), "github": gh},
        "verify": verify,
        "skill_usage": {
            "sessions": sessions,
            "events": events,
            "state": {"version": 1, "machine": "bench", "collected_at": iso(NOW)},
        },
    }


def scenario_09() -> dict:
    return {"prepare_repo": _prepare_09}


WORLDS = {"09-": scenario_09}
