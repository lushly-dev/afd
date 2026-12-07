"""The invented worlds of Scenarios 06 and 10: failure-to-pass pairing, failure labels,
confirmed/likely catches, missed findings, and weighing a check against review.

Scenario 06 (`count-a-catch-only-on-evidence`):
- `beds.yml / test / pnpm test:beds` over 30 days:
  - `pull_request`: 240 runs, 7 failed across 5 failure streaks (`confirmed-catch` on PR #12 with
    `failed_run: 5001`, `passed_run: 5007`, `tests_failed: ['rows keeps order']`, `source: 2`;
    `repeat-passed` on PR #18 with `failed_run: 5102`, `passed_run: 5103`; `tests-weakened` on
    PR #21; `base-moved` on PR #22; `superseded` on closed PR #23 without named tests ->
    `named_tests_share.pull_request = 0.8`).
  - `local`: 31 `pnpm verify` runs, 6 failed across 4 failure streaks (`confirmed-catch` from a
    lane run naming a test, `likely-catch`, `tests-changed`, and 16-day-old `unresolved` ->
    `named_tests_share.local = 0.25`).
  - Totals from `gate-outcome-collect`: `pairs: 7`, `unresolved: 1`, `superseded: 1`.

Scenario 10 (`weigh-a-check-against-review`):
- `beds.yml / test / pnpm test:beds` (`where: local`, 6 failures):
  - PR #12: Pass 1 passed verify and missed `parity` finding #1 (`findings_passed` #1); Pass 2
    by `model-a` missed a bug verify caught (`likely-catch`, `review-missed`).
  - PR #14: Pass 1 passed verify and missed `parity` finding #1 (`findings_passed` #2).
  - PR #18: Pass 1 by `model-a` reported `logic` finding #1 on `packages/beds/src/calc.ts`; a
    non-covered docs edit created a later tree where a lane verify run caught it
    (`confirmed-catch`, `review-reported`).
  - PR #20: local `repeat-passed` on its reviewed tree (`pull_request: 20`).
  - PR #24: older local `likely-catch` on a tree `model-a` read (`review-missed`).
  - Two older local failures without review (`likely-catch` -> `not-reviewed`; `tests-changed`).
- `shed.yml / browser / pnpm test:browser` (`where: pull_request`):
  - Two CI `confirmed-catch` pairs caught before review (`not-reviewed: 2`, `findings_passed: 0`).
"""

from __future__ import annotations

import json
import subprocess
from datetime import datetime, timedelta
from pathlib import Path

from world import NOW, iso

BEDS_PATHS = """\
name: Beds
on:
  pull_request:
    paths:
      - 'packages/beds/**'
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:beds
"""

SHED_PATHS = """\
name: Shed
on:
  pull_request:
    paths:
      - 'endpoints/shed/**'
jobs:
  browser:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:browser
"""

RUNNER_HEADER = (
    "2026-03-01T00:00:00.1000000Z ##[group]Operating System\n"
    "2026-03-01T00:00:00.1000001Z Ubuntu\n"
    "2026-03-01T00:00:00.1000002Z 24.04.1\n"
    "2026-03-01T00:00:00.1000003Z ##[endgroup]\n"
    "2026-03-01T00:00:00.1000004Z ##[group]Runner Image\n"
    "2026-03-01T00:00:00.1000005Z Image: ubuntu-24.04\n"
    "2026-03-01T00:00:00.1000006Z Version: 20260301.1.0\n"
    "2026-03-01T00:00:00.1000007Z ##[endgroup]\n"
)


def _ago(days: float, hours: float = 0.0) -> datetime:
    return NOW - timedelta(days=days, hours=hours)


def _uuid(n: int) -> str:
    return f"{n:08x}-0000-4000-8000-{n:012x}"


def _write_files(repo: Path, files: dict[str, str]) -> None:
    for rel, content in files.items():
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


def _git_out(git: list[str], *args: str) -> str:
    done = subprocess.run(  # noqa: S603 - fixed git args in temp repo
        [*git, *args], check=True, capture_output=True, text=True
    )
    return done.stdout.strip()


def _commit_on(
    repo: Path, git: list[str], base_ref: str | None, files: dict[str, str], message: str
) -> tuple[str, str]:
    """Checkout `base_ref` (detached) when given, write `files`, commit, return `(sha, tree)`."""
    if base_ref is not None:
        _git_out(git, "checkout", "-q", "--detach", base_ref)
    _write_files(repo, files)
    _git_out(git, "add", "-A")
    _git_out(git, "commit", "-q", "--allow-empty", "-m", message)
    return _git_out(git, "rev-parse", "HEAD"), _git_out(git, "rev-parse", "HEAD^{tree}")


def _job(
    job_id: int,
    name: str,
    step_name: str,
    conclusion: str,
    created: datetime,
    seconds: int = 120,
) -> dict:
    end = created + timedelta(seconds=seconds)
    return {
        "id": job_id,
        "name": name,
        "status": "completed",
        "conclusion": conclusion,
        "labels": ["ubuntu-latest"],
        "started_at": iso(created),
        "completed_at": iso(end),
        "steps": [
            {
                "name": "Set up job",
                "number": 1,
                "status": "completed",
                "conclusion": "success",
                "started_at": iso(created),
                "completed_at": iso(created),
            },
            {
                "name": step_name,
                "number": 2,
                "status": "completed",
                "conclusion": conclusion,
                "started_at": iso(created),
                "completed_at": iso(end),
            },
            {
                "name": "Complete job",
                "number": 3,
                "status": "completed",
                "conclusion": "success",
                "started_at": iso(end),
                "completed_at": iso(end),
            },
        ],
    }


def _add_ci_run(  # noqa: PLR0913 - recorded GitHub Actions run builder
    gh: dict,
    *,
    run_id: int,
    job_id: int,
    workflow: str,
    wf_name: str,
    job_name: str,
    step_name: str,
    conclusion: str,
    created: datetime,
    head: str,
    base: str,
    pr: int,
    log: str | None = None,
    seconds: int = 120,
) -> None:
    run = {
        "id": run_id,
        "name": wf_name,
        "path": f".github/workflows/{workflow}",
        "event": "pull_request",
        "status": "completed",
        "conclusion": conclusion,
        "run_attempt": 1,
        "head_sha": head,
        "head_branch": f"pr-{pr}",
        "pull_requests": [{"number": pr, "base": {"sha": base}}],
        "created_at": iso(created),
        "run_started_at": iso(created),
        "updated_at": iso(created + timedelta(seconds=seconds)),
    }
    gh["runs"].append(run)
    gh["attempts"][f"{run_id}:1"] = run
    gh["jobs"][f"{run_id}:1"] = [_job(job_id, job_name, step_name, conclusion, created, seconds)]
    if log is not None:
        # the checkout's merge line: the base the run tested, which the collector reads (#4470)
        checkout = f"2026-03-01T00:00:01Z HEAD is now at 0000000 Merge {head} into {base}\n"
        gh["logs"][str(job_id)] = checkout + log


def _verify_run(  # noqa: PLR0913 - recorded verify-runs lines builder
    run_num: int,
    started: datetime,
    *,
    tree: str,
    head: str | None,
    base: str | None,
    branch: str,
    result: str,
    seconds: float = 30.0,
    tests_failed: list[str] | None = None,
) -> list[dict]:
    rid = _uuid(run_num)
    step = {
        "name": "beds.yml: pnpm test:beds",
        "workflow": "beds.yml",
        "run": "pnpm test:beds",
        "origin": {"job": "test", "leg": "test", "step": "pnpm test:beds"},
    }
    lines: list[dict] = [
        {
            "v": 1,
            "kind": "plan",
            "run": rid,
            "at": iso(started),
            "started": iso(started),
            "tree": tree,
            "head": head,
            "base": base,
            "branch": branch,
            "clean": True,
            "runtime": {"node": "v26.0.0"},
            "steps": [step],
        },
        {
            "v": 1,
            "kind": "step",
            "run": rid,
            "index": 0,
            "result": result,
            "seconds": seconds,
        },
        {
            "v": 1,
            "kind": "end",
            "run": rid,
            "status": result,
            "tree_at_end": tree,
        },
    ]
    if tests_failed:
        lines.append(
            {
                "v": 1,
                "kind": "failures",
                "run": rid,
                "at": iso(started + timedelta(seconds=seconds)),
                "tests": tests_failed,
                "total": len(tests_failed),
                "by_step": [[0, tests_failed]],
            }
        )
    return lines


def _review_body(passes: list[tuple[int, str, str]], findings: list[dict]) -> str:
    header = {
        "format": "afd-findings",
        "version": 1,
        "passes": [
            {"pass": p, "reviewer": reviewer, "effort": "high", "tree": tree}
            for p, reviewer, tree in passes
        ],
        "findings": sum(f["class"] != "missing-test" for f in findings),
        "missing_tests": sum(f["class"] == "missing-test" for f in findings),
    }
    lines = "\n".join(json.dumps(line, separators=(",", ":")) for line in [header, *findings])
    return f"Summary.\n\n## Review\n\n```afd-findings\n{lines}\n```\n"


def _prepare_06(repo: Path, git: list[str]) -> dict:  # noqa: PLR0915 - scenario 06 world
    base_files = {
        ".github/workflows/beds.yml": BEDS_PATHS,
        "packages/beds/package.json": '{"name": "beds"}\n',
        "packages/beds/src/rows.ts": "export function rows(a: number[]) { return a; }\n",
        "packages/beds/src/order.ts": "export function order(a: number[]) { return a; }\n",
        "packages/beds/test/rows.test.js": (
            "import test from 'node:test';\n"
            "import assert from 'node:assert/strict';\n"
            "test('rows keeps order', () => {\n"
            "  assert.deepEqual([1, 2], [1, 2]);\n"
            "});\n"
        ),
        "README.md": "# Beds\n",
    }
    main_base, _ = _commit_on(repo, git, None, base_files, "chore: init beds")
    main_moved, _ = _commit_on(repo, git, main_base, {"README.md": "# Beds v2\n"}, "docs: update")
    _git_out(git, "update-ref", "refs/remotes/origin/main", main_moved)

    # PR #12: confirmed-catch (2 source files changed, 0 tests, named test passes)
    c12_fail, _ = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 1;\n"}, "pr12: fail"
    )
    c12_pass, _ = _commit_on(
        repo,
        git,
        c12_fail,
        {
            "packages/beds/src/rows.ts": "export const r = 2;\n",
            "packages/beds/src/order.ts": "export const o = 2;\n",
        },
        "pr12: fix",
    )

    # PR #18: repeat-passed (identical commit)
    c18, _ = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 18;\n"}, "pr18: head"
    )

    # PR #21: tests-weakened (skips test in rows.test.js)
    c21_fail, _ = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 21;\n"}, "pr21: fail"
    )
    c21_pass, _ = _commit_on(
        repo,
        git,
        c21_fail,
        {
            "packages/beds/test/rows.test.js": (
                "import test from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                "test.skip('rows keeps order', () => {\n"
                "  assert.deepEqual([1, 2], [1, 2]);\n"
                "});\n"
            )
        },
        "pr21: skip test",
    )

    # PR #22: base-moved
    c22_fail, _ = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 22;\n"}, "pr22: fail"
    )
    c22_pass, _ = _commit_on(
        repo, git, main_moved, {"packages/beds/src/rows.ts": "export const r = 22;\n"}, "pr22: base"
    )

    # PR #23: superseded (closed without passing)
    c23_fail, _ = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 23;\n"}, "pr23: fail"
    )

    # Local branch commits
    c_l1_fail, t_l1_fail = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 101;\n"}, "l1: fail"
    )
    c_l1_pass, t_l1_pass = _commit_on(
        repo, git, c_l1_fail, {"packages/beds/src/rows.ts": "export const r = 102;\n"}, "l1: pass"
    )
    c_l2_fail, t_l2_fail = _commit_on(
        repo, git, main_base, {"packages/beds/src/order.ts": "export const o = 201;\n"}, "l2: fail"
    )
    c_l2_pass, t_l2_pass = _commit_on(
        repo, git, c_l2_fail, {"packages/beds/src/order.ts": "export const o = 202;\n"}, "l2: pass"
    )
    c_l3_fail, t_l3_fail = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 301;\n"}, "l3: fail"
    )
    c_l3_pass, t_l3_pass = _commit_on(
        repo,
        git,
        c_l3_fail,
        {
            "packages/beds/test/rows.test.js": (
                "import test from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                "test('rows keeps order', () => {\n"
                "  assert.deepEqual([1, 2], [1, 2]);\n"
                "  assert.deepEqual([2, 1], [2, 1]);\n"
                "});\n"
            )
        },
        "l3: update test",
    )
    c_l4_fail, t_l4_fail = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const r = 401;\n"}, "l4: fail"
    )
    _, t_clean = _commit_on(
        repo, git, main_moved, {"packages/beds/src/rows.ts": "export const r = 500;\n"}, "clean"
    )
    _git_out(git, "checkout", "-q", "--detach", main_moved)

    fail_log = RUNNER_HEADER + "2026-03-01T00:00:05Z ✖ rows keeps order (4.0ms)\n"
    pass_log = RUNNER_HEADER + "2026-03-01T00:00:05Z ✔ rows keeps order (3.0ms)\n"
    unnamed_fail_log = RUNNER_HEADER + "2026-03-01T00:00:05Z Error: build exited 1\n"

    gh: dict = {
        "runs": [],
        "attempts": {},
        "jobs": {},
        "logs": {},
        "pull_states": {
            "23": {"number": 23, "state": "closed", "merged_at": None},
        },
    }
    jid = 90000

    def next_job() -> int:
        nonlocal jid
        jid += 1
        return jid

    # PR #12 (confirmed-catch, 2 failed runs -> 1 streak, newest at ago(2))
    _add_ci_run(
        gh,
        run_id=5001,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(2, 4),
        head=c12_fail,
        base=main_base,
        pr=12,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5004,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(2, 3),
        head=c12_fail,
        base=main_base,
        pr=12,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5007,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="success",
        created=_ago(2, 2),
        head=c12_pass,
        base=main_base,
        pr=12,
        log=pass_log,
    )

    # PR #18 (repeat-passed, 2nd newest at ago(3))
    _add_ci_run(
        gh,
        run_id=5102,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(3, 4),
        head=c18,
        base=main_base,
        pr=18,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5103,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="success",
        created=_ago(3, 3),
        head=c18,
        base=main_base,
        pr=18,
        log=pass_log,
    )

    # PR #21 (tests-weakened, 2 failed runs -> 1 streak, ago(5))
    _add_ci_run(
        gh,
        run_id=5201,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(5, 4),
        head=c21_fail,
        base=main_base,
        pr=21,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5202,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(5, 3),
        head=c21_fail,
        base=main_base,
        pr=21,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5203,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="success",
        created=_ago(5, 2),
        head=c21_pass,
        base=main_base,
        pr=21,
        log=pass_log,
    )

    # PR #22 (base-moved, ago(7))
    _add_ci_run(
        gh,
        run_id=5301,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(7, 4),
        head=c22_fail,
        base=main_base,
        pr=22,
        log=fail_log,
    )
    _add_ci_run(
        gh,
        run_id=5302,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="success",
        created=_ago(7, 3),
        head=c22_pass,
        base=main_moved,
        pr=22,
        log=pass_log,
    )

    # PR #23 (superseded, closed without pass, unnamed failure -> 4/5 = 0.8 named_tests_share)
    _add_ci_run(
        gh,
        run_id=5401,
        job_id=next_job(),
        workflow="beds.yml",
        wf_name="Beds",
        job_name="test",
        step_name="Run pnpm test:beds",
        conclusion="failure",
        created=_ago(9, 4),
        head=c23_fail,
        base=main_base,
        pr=23,
        log=unnamed_fail_log,
    )

    # 229 standalone passing PR runs -> 229 + 4 streak passes + 7 failed = 240 total runs
    for idx in range(229):
        day_offset = 1 + (idx % 28)
        hour_offset = (idx // 28) * 2
        _add_ci_run(
            gh,
            run_id=6000 + idx,
            job_id=next_job(),
            workflow="beds.yml",
            wf_name="Beds",
            job_name="test",
            step_name="Run pnpm test:beds",
            conclusion="success",
            created=_ago(day_offset, hour_offset),
            head=main_moved,
            base=main_moved,
            pr=100 + idx,
            seconds=60,
        )

    # 31 local verify runs: 6 failed across 4 streaks + 3 streak passes + 22 standalone passes
    verify: list[dict] = []
    # Streak 1 (confirmed-catch via lane failing test names, 2 failed + 1 passed)
    verify.extend(
        _verify_run(
            1,
            _ago(2, 6),
            tree=t_l1_fail,
            head=c_l1_fail,
            base=main_base,
            branch="feat/lane-catch",
            result="failed",
            tests_failed=["rows keeps order"],
        )
    )
    verify.extend(
        _verify_run(
            2,
            _ago(2, 5),
            tree=t_l1_fail,
            head=c_l1_fail,
            base=main_base,
            branch="feat/lane-catch",
            result="failed",
            tests_failed=["rows keeps order"],
        )
    )
    verify.extend(
        _verify_run(
            3,
            _ago(2, 4),
            tree=t_l1_pass,
            head=c_l1_pass,
            base=main_base,
            branch="feat/lane-catch",
            result="passed",
        )
    )
    # Streak 2 (likely-catch, 2 failed + 1 passed, no failing test names)
    verify.extend(
        _verify_run(
            4,
            _ago(4, 6),
            tree=t_l2_fail,
            head=c_l2_fail,
            base=main_base,
            branch="feat/local-likely",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            5,
            _ago(4, 5),
            tree=t_l2_fail,
            head=c_l2_fail,
            base=main_base,
            branch="feat/local-likely",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            6,
            _ago(4, 4),
            tree=t_l2_pass,
            head=c_l2_pass,
            base=main_base,
            branch="feat/local-likely",
            result="passed",
        )
    )
    # Streak 3 (tests-changed, 1 failed + 1 passed)
    verify.extend(
        _verify_run(
            7,
            _ago(6, 6),
            tree=t_l3_fail,
            head=c_l3_fail,
            base=main_base,
            branch="feat/local-tests",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            8,
            _ago(6, 5),
            tree=t_l3_pass,
            head=c_l3_pass,
            base=main_base,
            branch="feat/local-tests",
            result="passed",
        )
    )
    # Streak 4 (unresolved: 16 days old, no pass)
    verify.extend(
        _verify_run(
            9,
            _ago(16, 4),
            tree=t_l4_fail,
            head=c_l4_fail,
            base=main_base,
            branch="feat/local-old",
            result="failed",
        )
    )
    # 22 standalone passing local runs
    for idx in range(22):
        verify.extend(
            _verify_run(
                10 + idx,
                _ago(1 + idx, 2),
                tree=t_clean,
                head=main_moved,
                base=main_moved,
                branch=f"feat/pass-{idx}",
                result="passed",
            )
        )

    return {"github": {"now": iso(NOW), "github": gh}, "verify": verify}


def _prepare_10(repo: Path, git: list[str]) -> dict:  # noqa: PLR0915 - scenario 10 world
    base_files = {
        ".github/workflows/beds.yml": BEDS_PATHS,
        ".github/workflows/shed.yml": SHED_PATHS,
        "packages/beds/package.json": '{"name": "beds"}\n',
        "packages/beds/src/parity.ts": "export const parity = 1;\n",
        "packages/beds/src/edge.ts": "export const edge = 1;\n",
        "packages/beds/src/rows.ts": "export const rows = 1;\n",
        "packages/beds/src/calc.ts": "export const calc = 1;\n",
        "packages/beds/src/order.ts": "export const order = 1;\n",
        "packages/beds/test/rows.test.js": (
            "import test from 'node:test';\n"
            "import assert from 'node:assert/strict';\n"
            "test('rows keeps order', () => { assert.equal(1, 1); });\n"
        ),
        "endpoints/shed/package.json": '{"name": "shed"}\n',
        "endpoints/shed/src/browser.ts": "export const browser = 1;\n",
        "docs/notes.md": "# Notes\n",
    }
    main_base, _ = _commit_on(repo, git, None, base_files, "chore: init beds and shed")
    _git_out(git, "update-ref", "refs/remotes/origin/main", main_base)

    # PR #12: Pass 1 passed verify (missed parity finding #1); Pass 2 missed bug caught locally
    c12_p1, t12_p1 = _commit_on(
        repo,
        git,
        main_base,
        {"packages/beds/src/parity.ts": "export const parity = 12;\n"},
        "pr12: p1",
    )
    c12_p2, t12_p2 = _commit_on(
        repo,
        git,
        c12_p1,
        {
            "packages/beds/src/parity.ts": "export const parity = 120;\n",
            "packages/beds/src/rows.ts": "export const rows = 12;\n",
        },
        "pr12: p2",
    )
    c12_fix, t12_fix = _commit_on(
        repo, git, c12_p2, {"packages/beds/src/rows.ts": "export const rows = 121;\n"}, "pr12: fix"
    )

    # PR #14: Pass 1 passed verify (missed parity finding #1)
    c14_p1, t14_p1 = _commit_on(
        repo, git, main_base, {"packages/beds/src/edge.ts": "export const edge = 14;\n"}, "pr14: p1"
    )

    # PR #18: Pass 1 reported logic finding #1 on calc.ts; docs edit created later tree t18_fail
    # differing in no file beds.yml covers -> lane verify caught it -> review-reported!
    c18_rev, t18_rev = _commit_on(
        repo,
        git,
        main_base,
        {"packages/beds/src/calc.ts": "export const calc = 18;\n"},
        "pr18: rev",
    )
    c18_fail, t18_fail = _commit_on(
        repo, git, c18_rev, {"docs/notes.md": "# Notes for PR 18\n"}, "pr18: docs only"
    )
    c18_fix, t18_fix = _commit_on(
        repo,
        git,
        c18_fail,
        {"packages/beds/src/calc.ts": "export const calc = 181;\n"},
        "pr18: fix",
    )

    # PR #20: local repeat-passed on reviewed tree t20_p1
    c20_p1, t20_p1 = _commit_on(
        repo,
        git,
        main_base,
        {"packages/beds/src/order.ts": "export const order = 20;\n"},
        "pr20: p1",
    )

    # PR #24: older local likely-catch on reviewed tree t24_p1 -> review-missed
    c24_p1, t24_p1 = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const rows = 24;\n"}, "pr24: p1"
    )
    c24_fix, t24_fix = _commit_on(
        repo, git, c24_p1, {"packages/beds/src/rows.ts": "export const rows = 241;\n"}, "pr24: fix"
    )

    # Older unreviewed local likely-catch -> not-reviewed
    c_unrev_fail, t_unrev_fail = _commit_on(
        repo,
        git,
        main_base,
        {"packages/beds/src/order.ts": "export const order = 90;\n"},
        "unrev: fail",
    )
    c_unrev_pass, t_unrev_pass = _commit_on(
        repo,
        git,
        c_unrev_fail,
        {"packages/beds/src/order.ts": "export const order = 91;\n"},
        "unrev: fix",
    )

    # Older local tests-changed (non-catch)
    c_tc_fail, t_tc_fail = _commit_on(
        repo, git, main_base, {"packages/beds/src/rows.ts": "export const rows = 95;\n"}, "tc: fail"
    )
    c_tc_pass, t_tc_pass = _commit_on(
        repo,
        git,
        c_tc_fail,
        {
            "packages/beds/test/rows.test.js": (
                "import test from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                "test('rows keeps order', () => { assert.equal(1, 1); assert.equal(2, 2); });\n"
            )
        },
        "tc: update test",
    )

    # Shed CI browser catches (both caught before any review -> not-reviewed: 2)
    c31_fail, _ = _commit_on(
        repo,
        git,
        main_base,
        {"endpoints/shed/src/browser.ts": "export const browser = 31;\n"},
        "pr31: fail",
    )
    c31_pass, t31_pass = _commit_on(
        repo,
        git,
        c31_fail,
        {"endpoints/shed/src/browser.ts": "export const browser = 311;\n"},
        "pr31: fix",
    )
    c32_fail, _ = _commit_on(
        repo,
        git,
        main_base,
        {"endpoints/shed/src/browser.ts": "export const browser = 32;\n"},
        "pr32: fail",
    )
    c32_pass, t32_pass = _commit_on(
        repo,
        git,
        c32_fail,
        {"endpoints/shed/src/browser.ts": "export const browser = 321;\n"},
        "pr32: fix",
    )
    _git_out(git, "checkout", "-q", "--detach", main_base)

    # Reviews (merged PR bodies with afd-findings blocks)
    pull_list = [
        {
            "number": 12,
            "state": "closed",
            "merged_at": iso(_ago(2)),
            "updated_at": iso(_ago(2) + timedelta(minutes=5)),
            "body": _review_body(
                [(1, "model-a", t12_p1), (2, "model-a", t12_p2)],
                [
                    {
                        "id": "1",
                        "pass": 1,
                        "label": "blocker",
                        "class": "parity",
                        "file": "packages/beds/src/parity.ts",
                        "lines": "1",
                        "disposition": "valid",
                        "decision": "open",
                    }
                ],
            ),
        },
        {
            "number": 14,
            "state": "closed",
            "merged_at": iso(_ago(4)),
            "updated_at": iso(_ago(4) + timedelta(minutes=5)),
            "body": _review_body(
                [(1, "model-a", t14_p1)],
                [
                    {
                        "id": "1",
                        "pass": 1,
                        "label": "blocker",
                        "class": "parity",
                        "file": "packages/beds/src/edge.ts",
                        "lines": "1",
                        "disposition": "valid",
                        "decision": "open",
                    }
                ],
            ),
        },
        {
            "number": 18,
            "state": "closed",
            "merged_at": iso(_ago(3)),
            "updated_at": iso(_ago(3) + timedelta(minutes=5)),
            "body": _review_body(
                [(1, "model-a", t18_rev)],
                [
                    {
                        "id": "1",
                        "pass": 1,
                        "label": "blocker",
                        "class": "logic",
                        "file": "packages/beds/src/calc.ts",
                        "lines": "1",
                        "disposition": "valid",
                        "decision": "open",
                    }
                ],
            ),
        },
        {
            "number": 20,
            "state": "closed",
            "merged_at": iso(_ago(5)),
            "updated_at": iso(_ago(5) + timedelta(minutes=5)),
            "body": _review_body([(1, "model-a", t20_p1)], []),
        },
        {
            "number": 24,
            "state": "closed",
            "merged_at": iso(_ago(8)),
            "updated_at": iso(_ago(8) + timedelta(minutes=5)),
            "body": _review_body([(1, "model-a", t24_p1)], []),
        },
        # PR #31 & #32 were reviewed ONLY on the fixed trees after CI caught the bugs
        {
            "number": 31,
            "state": "closed",
            "merged_at": iso(_ago(6)),
            "updated_at": iso(_ago(6) + timedelta(minutes=5)),
            "body": _review_body([(1, "model-a", t31_pass)], []),
        },
        {
            "number": 32,
            "state": "closed",
            "merged_at": iso(_ago(7)),
            "updated_at": iso(_ago(7) + timedelta(minutes=5)),
            "body": _review_body([(1, "model-a", t32_pass)], []),
        },
    ]

    # CI runs for shed.yml browser (2 confirmed-catch pairs, caught before review)
    browser_fail_log = RUNNER_HEADER + "2026-03-01T00:00:05Z ✖ browser opens menu (5.0ms)\n"
    browser_pass_log = RUNNER_HEADER + "2026-03-01T00:00:05Z ✔ browser opens menu (4.0ms)\n"
    gh: dict = {"runs": [], "attempts": {}, "jobs": {}, "logs": {}, "pull_list": pull_list}
    _add_ci_run(
        gh,
        run_id=8101,
        job_id=95001,
        workflow="shed.yml",
        wf_name="Shed",
        job_name="browser",
        step_name="Run pnpm test:browser",
        conclusion="failure",
        created=_ago(6, 4),
        head=c31_fail,
        base=main_base,
        pr=31,
        log=browser_fail_log,
    )
    _add_ci_run(
        gh,
        run_id=8102,
        job_id=95002,
        workflow="shed.yml",
        wf_name="Shed",
        job_name="browser",
        step_name="Run pnpm test:browser",
        conclusion="success",
        created=_ago(6, 2),
        head=c31_pass,
        base=main_base,
        pr=31,
        log=browser_pass_log,
    )
    _add_ci_run(
        gh,
        run_id=8201,
        job_id=95003,
        workflow="shed.yml",
        wf_name="Shed",
        job_name="browser",
        step_name="Run pnpm test:browser",
        conclusion="failure",
        created=_ago(7, 4),
        head=c32_fail,
        base=main_base,
        pr=32,
        log=browser_fail_log,
    )
    _add_ci_run(
        gh,
        run_id=8202,
        job_id=95004,
        workflow="shed.yml",
        wf_name="Shed",
        job_name="browser",
        step_name="Run pnpm test:browser",
        conclusion="success",
        created=_ago(7, 2),
        head=c32_pass,
        base=main_base,
        pr=32,
        log=browser_pass_log,
    )

    # Local verify runs for beds.yml
    verify: list[dict] = []
    # Passed verify runs on PR #12 Pass 1 and PR #14 Pass 1 -> findings_passed = 2
    verify.extend(
        _verify_run(
            1,
            _ago(2, 8),
            tree=t12_p1,
            head=c12_p1,
            base=main_base,
            branch="pr-12-p1",
            result="passed",
        )
    )
    verify.extend(
        _verify_run(
            2,
            _ago(4, 4),
            tree=t14_p1,
            head=c14_p1,
            base=main_base,
            branch="pr-14-p1",
            result="passed",
        )
    )
    # 1st newest local failure: PR #12 Pass 2 -> likely-catch + review-missed
    verify.extend(
        _verify_run(
            3,
            _ago(2, 3),
            tree=t12_p2,
            head=c12_p2,
            base=main_base,
            branch="pr-12-p2",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            4,
            _ago(2, 2),
            tree=t12_fix,
            head=c12_fix,
            base=main_base,
            branch="pr-12-p2",
            result="passed",
        )
    )
    # 2nd newest local failure: PR #18 (later non-covered tree) -> confirmed-catch + review-reported
    verify.extend(
        _verify_run(
            5,
            _ago(3, 3),
            tree=t18_fail,
            head=c18_fail,
            base=main_base,
            branch="pr-18",
            result="failed",
            tests_failed=["rows keeps order"],
        )
    )
    verify.extend(
        _verify_run(
            6,
            _ago(3, 2),
            tree=t18_fix,
            head=c18_fix,
            base=main_base,
            branch="pr-18",
            result="passed",
        )
    )
    # 3rd newest local failure: PR #20 -> repeat-passed
    verify.extend(
        _verify_run(
            7,
            _ago(5, 3),
            tree=t20_p1,
            head=c20_p1,
            base=main_base,
            branch="pr-20",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            8,
            _ago(5, 2),
            tree=t20_p1,
            head=c20_p1,
            base=main_base,
            branch="pr-20",
            result="passed",
        )
    )
    # 4th local failure: PR #24 -> likely-catch + review-missed
    verify.extend(
        _verify_run(
            9,
            _ago(8, 3),
            tree=t24_p1,
            head=c24_p1,
            base=main_base,
            branch="pr-24",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            10,
            _ago(8, 2),
            tree=t24_fix,
            head=c24_fix,
            base=main_base,
            branch="pr-24",
            result="passed",
        )
    )
    # 5th local failure: unreviewed -> likely-catch + not-reviewed
    verify.extend(
        _verify_run(
            11,
            _ago(10, 3),
            tree=t_unrev_fail,
            head=c_unrev_fail,
            base=main_base,
            branch="feat/unrev",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            12,
            _ago(10, 2),
            tree=t_unrev_pass,
            head=c_unrev_pass,
            base=main_base,
            branch="feat/unrev",
            result="passed",
        )
    )
    # 6th local failure: tests-changed (non-catch)
    verify.extend(
        _verify_run(
            13,
            _ago(12, 3),
            tree=t_tc_fail,
            head=c_tc_fail,
            base=main_base,
            branch="feat/tc",
            result="failed",
        )
    )
    verify.extend(
        _verify_run(
            14,
            _ago(12, 2),
            tree=t_tc_pass,
            head=c_tc_pass,
            base=main_base,
            branch="feat/tc",
            result="passed",
        )
    )

    return {"github": {"now": iso(NOW), "github": gh}, "verify": verify}


def scenario_06() -> dict:
    return {"prepare_repo": _prepare_06}


def scenario_10() -> dict:
    return {"prepare_repo": _prepare_10}


WORLDS = {"06-": scenario_06, "10-": scenario_10}
