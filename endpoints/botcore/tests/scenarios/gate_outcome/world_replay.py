"""The invented worlds of Scenarios 07 and 08: replaying a proposed trigger narrowing or move to
daily, and tracking post-decision outcomes (`holding`, `kept`, `contradicted`, `superseded`,
`due`, `since`, `undecided`).

Scenario 07 (`replay-a-narrower-trigger`):
- `shed.yml` at `origin/main` has `pull_request.paths: ['endpoints/shed/**', 'packages/beds/**']`
  plus `merge_group`, `push`, and `schedule`. Its working tree narrows `pull_request.paths` by
  adding `'!packages/beds/**/*.md'` (for `from_branch: true` and `decision_out`).
- Standing decision `shed-browser-kept` (`kind: kept`, `job: browser`) at `origin/main`.
- 60 days of history (earlier 55 days pre-seeded in the record, newest 5 days collected live
  through `gate-outcome-collect`):
  - `shed.yml`: 48 doc-only `pull_request` runs (`packages/beds/README.md`, 610 min total, job
    `desktop` ran, `browser` skipped; `beds.yml` also ran on all 48 heads), 3 `pull_request` runs
    whose compare returns 404 (`not_replayed: 3`, `browser` ran), 269 `pull_request` runs and
    228 `push` runs on `endpoints/shed/src/a.ts` where `browser` ran (`3 + 269 + 228 = 500` runs
    of `browser`, 6,500 min total, with 3 `confirmed-catch` [1 also failed in `desktop`], 6
    `likely-catch` [2 also failed in `desktop`], and 4 `repeat-passed` pairs).
  - `beds.yml`: 480 `pull_request` runs where `gate` ran (80 min total, 0 CI failures) and 62
    local `pnpm verify` runs for `beds.yml / gate` with 5 local failures.

Scenario 08 (`see-whether-a-change-worked`):
- Six format-2/1 decision files at `origin/main`:
  - `beds-unit-tests` (`kept`, 12d ago, not due)
  - `beds-gate-restored` (`restored`, 15d ago, replaces `beds-gate-daily`, not due)
  - `shed-browser-daily` (`moved-to-daily`, 21d ago, contradicted by scheduled run `7001`)
  - `shed-documents-trigger` (`trigger-narrowed`, 30d ago, approved by owner, replay 48/610,
    since 26 runs skipped / 340 min, 0 failures elsewhere)
  - `beds-gate-daily` (`moved-to-daily`, 38d ago, superseded by `beds-gate-restored`)
  - `beds-rows-parity` (`check-added`, 40d ago, 0 later findings/escapes, due)
- Plus an undecided commit on `origin/main` narrowing `beds.yml`'s `pull_request.paths`.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from datetime import datetime, timedelta
from pathlib import Path

from world import NOW, iso, sha

SHED_BASE = """\
name: Shed
on:
  pull_request:
    paths:
      - 'endpoints/shed/**'
      - 'packages/beds/**'
  merge_group:
  push:
    branches: [main]
  schedule:
    - cron: '0 6 * * *'
jobs:
  desktop:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:desktop
  browser:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:browser
"""

SHED_NARROWED = """\
name: Shed
on:
  pull_request:
    paths:
      - 'endpoints/shed/**'
      - 'packages/beds/**'
      - '!packages/beds/**/*.md'
  merge_group:
  push:
    branches: [main]
  schedule:
    - cron: '0 6 * * *'
jobs:
  desktop:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:desktop
  browser:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:browser
"""

BEDS_BASE = """\
name: Beds
on:
  pull_request:
    paths:
      - 'packages/beds/**'
  merge_group:
  schedule:
    - cron: '0 6 * * *'
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:beds
  gate:
    runs-on: ubuntu-latest
    steps:
      - name: Quality gate
        run: pnpm check
"""

BEDS_UNDECIDED_PATHS = """\
name: Beds
on:
  pull_request:
    paths:
      - 'packages/beds/**'
      - '!packages/beds/**/*.md'
  merge_group:
  schedule:
    - cron: '0 6 * * *'
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:beds
  gate:
    runs-on: ubuntu-latest
    steps:
      - name: Quality gate
        run: pnpm check
"""

PACKAGE = '{\n  "scripts": {\n    "check": "pnpm check:beds"\n  }\n}\n'


def _git_at(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%S+0000")


def _seal(entry: dict) -> str:
    content = {k: v for k, v in entry.items() if k != "digest"}
    raw = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    sealed = {**content, "digest": hashlib.sha256(raw.encode("utf-8")).hexdigest()}
    return json.dumps(sealed, indent="\t") + "\n"


def _write_files(repo: Path, files: dict[str, str]) -> None:
    for rel, text in files.items():
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def _commit(repo: Path, git: list[str], files: dict[str, str], message: str, when: datetime) -> str:
    _write_files(repo, files)
    ts = _git_at(when)
    env = {**os.environ, "GIT_AUTHOR_DATE": ts, "GIT_COMMITTER_DATE": ts}
    subprocess.run([*git, "add", "-A"], check=True, capture_output=True)  # noqa: S603
    subprocess.run(  # noqa: S603
        [*git, "commit", "-q", "--allow-empty", "-m", message],
        check=True,
        capture_output=True,
        env=env,
    )
    return subprocess.run(  # noqa: S603
        [*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()


def _shape_digest(workflow: str, jobs: list) -> str:
    text = json.dumps([workflow, jobs], separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]


def _make_job(
    job_id: int, name: str, step_name: str, conclusion: str, created: datetime, seconds: int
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


def _seed_run_lines(  # noqa: PLR0913 - compact pre-seeded record line builder
    lines: list[dict],
    shapes_added: set[str],
    *,
    run_id: int,
    wf_file: str,
    wf_name: str,
    event: str,
    conclusion: str,
    created: datetime,
    head: str,
    base: str | None,
    pr: int | None,
    job_specs: list[tuple[str, str, str, int]],
    at: str,
) -> None:
    wf_path = f".github/workflows/{wf_file}"
    total_sec = sum(s for _, _, _, s in job_specs)
    lines.append(
        {
            "id": f"run:{run_id}:1",
            "kind": "run",
            "v": 3,
            "at": at,
            "run": run_id,
            "attempt": 1,
            "workflow": wf_path,
            "name": wf_name,
            "event": event,
            "status": "completed",
            "conclusion": conclusion,
            "head": head,
            "base": base,
            "pr": pr,
            "created": iso(created),
            "started": iso(created),
            "updated": iso(created + timedelta(seconds=total_sec)),
            # a pull request run's tested base, read from its checkout (#4470)
            **({"tested_base": base} if event == "pull_request" and base else {}),
        }
    )
    ordered = sorted(job_specs, key=lambda spec: spec[0])
    shape_jobs = [[jname, ["Set up job", sname, "Complete job"]] for jname, sname, _, _ in ordered]
    sdig = _shape_digest(wf_path, shape_jobs)
    if sdig not in shapes_added:
        shapes_added.add(sdig)
        lines.append(
            {
                "id": f"shape:{sdig}",
                "kind": "shape",
                "v": 3,
                "at": at,
                "workflow": wf_path,
                "jobs": shape_jobs,
            }
        )
    seconds = [[sec, [0, sec, 0]] for _, _, _, sec in ordered]
    step_line: dict = {
        "id": f"steps:{run_id}:1",
        "kind": "steps",
        "v": 3,
        "at": at,
        "run": run_id,
        "attempt": 1,
        "shape": sdig,
        "seconds": seconds,
    }
    if conclusion != "success" or any(end != "success" for _, _, end, _ in ordered):
        step_line["conclusions"] = [[end, ["success", end, "success"]] for _, _, end, _ in ordered]
    lines.append(step_line)


def _seed_pair_line(  # noqa: PLR0913 - compact pre-seeded pair line builder
    *,
    wf_file: str,
    check: str,
    where: str,
    pr: int,
    failed_run: int,
    passed_run: int,
    failed_at: datetime,
    passed_at: datetime,
    failed_head: str,
    passed_head: str,
    label: str,
    tests_failed: list[str],
    at: str,
) -> dict:
    from botcore.commands.gate_outcome.pairs_schema import pair_id

    pid = pair_id("ci", check, where, f"{failed_run}:1")
    return {
        "id": pid,
        "kind": "pair",
        "v": 1,
        "at": at,
        "source": "ci",
        "check": check,
        "workflow": wf_file,
        "where": where,
        "pr": pr,
        "failed_run": failed_run,
        "failed_attempt": 1,
        "failed_at": iso(failed_at),
        "attempts": 1,
        "failed_head": failed_head,
        "failed_tree": None,
        "passed_run": passed_run,
        "passed_attempt": 1,
        "passed_at": iso(passed_at),
        "passed_head": passed_head,
        "passed_tree": None,
        "label": label,
        "facts": {
            "source": 1 if label in ("confirmed-catch", "likely-catch") else 0,
            "tests": 0,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        },
        "tests_failed": tests_failed,
        "tests_passed_later": True if tests_failed else None,
        "test_changes": [],
        "changed_files": ["endpoints/shed/src/a.ts"]
        if label in ("confirmed-catch", "likely-catch")
        else [],
        "diff_status": "same" if label == "repeat-passed" else "read",
    }


def _prepare_07(repo: Path, git: list[str]) -> dict:  # noqa: PLR0915 - scenario 07 world
    kept_entry = _seal(
        {
            "format": 2,
            "id": "shed-browser-kept",
            "kind": "kept",
            "date": "2026-02-01",
            "target": {"workflow": "shed.yml", "job": "browser"},
            "replay": {
                "days": 60,
                "runs_considered": 500,
                "runs_skipped": 500,
                "minutes": 6500,
                "failures": 13,
                "not_replayed": 0,
                "events": ["schedule"],
            },
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Browser suite caught 9 defects on pull requests in 60 days"],
            "expected": "Keep browser tests on pull requests",
            "look_again": "2026-05-01",
            "replaces": None,
        }
    )
    base_sha = _commit(
        repo,
        git,
        {
            ".github/workflows/shed.yml": SHED_BASE,
            ".github/workflows/beds.yml": BEDS_BASE,
            "package.json": PACKAGE,
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/README.md": "# Beds\n",
            "endpoints/shed/package.json": '{"name": "shed"}\n',
            "endpoints/shed/src/a.ts": "export const a = 1;\n",
            "scripts/policy/gate-decisions/shed-browser-kept.json": kept_entry,
        },
        "chore: baseline workflows and kept decision",
        NOW - timedelta(days=50),
    )
    subprocess.run(  # noqa: S603
        [*git, "update-ref", "refs/remotes/origin/main", base_sha],
        check=True,
        capture_output=True,
    )
    # Working-tree proposal for `from_branch: true` in Step 3 (uncommitted change vs origin/main)
    _write_files(repo, {".github/workflows/shed.yml": SHED_NARROWED})

    # Pre-seed days 59..4 (earlier 56 days) in the record; leave days 3..0 (4 days) for live
    # `gate-outcome-collect` in Step 1 so the 60-day history completes well under 1,000 requests.
    day0 = NOW.replace(hour=0, minute=0, second=0, microsecond=0)
    seed_end = day0 - timedelta(days=3)
    seed_start = day0 - timedelta(days=59)
    seed_at = iso(seed_end - timedelta(minutes=5))

    seed_lines: list[dict] = []
    shapes_added: set[str] = set()
    gh: dict = {"runs": [], "attempts": {}, "jobs": {}, "logs": {}, "compares": {}}
    run_id = 10000
    job_id = 50000

    def next_run() -> int:
        nonlocal run_id
        run_id += 1
        return run_id

    def next_job() -> int:
        nonlocal job_id
        job_id += 1
        return job_id

    def add_live_run(  # noqa: PLR0913 - test run builder
        *,
        wf_file: str,
        wf_name: str,
        event: str,
        conclusion: str,
        created: datetime,
        head: str,
        base: str | None,
        pr: int | None,
        job_specs: list[tuple[str, str, str, int]],
    ) -> int:
        rid = next_run()
        total_sec = sum(s for _, _, _, s in job_specs)
        run = {
            "id": rid,
            "name": wf_name,
            "path": f".github/workflows/{wf_file}",
            "event": event,
            "status": "completed",
            "conclusion": conclusion,
            "run_attempt": 1,
            "head_sha": head,
            "head_branch": f"pr-{pr}" if pr else "main",
            "pull_requests": [{"number": pr, "base": {"sha": base}}]
            if event == "pull_request" and pr is not None and base is not None
            else [],
            "created_at": iso(created),
            "run_started_at": iso(created),
            "updated_at": iso(created + timedelta(seconds=total_sec)),
        }
        gh["runs"].append(run)
        gh["attempts"][f"{rid}:1"] = run
        gh["jobs"][f"{rid}:1"] = [
            _make_job(next_job(), jname, sname, jend, created, sec)
            for jname, sname, jend, sec in job_specs
        ]
        return rid

    # 1. 48 doc-only pull_request runs (packages/beds/README.md):
    #    - shed.yml runs desktop (762s or 763s -> exact 36,600s = 610 min), browser skipped
    #    - beds.yml runs gate (10s) on the exact same 48 heads -> still_ran: [{beds.yml, 48}]
    #    Put 40 in pre-seeded record and 8 in live days 3..0 (testing live compare API!).
    for idx in range(48):
        head = sha(1000 + idx)
        sec = 762 if idx < 24 else 763
        if idx < 40:
            created = seed_start + timedelta(days=idx + 1, hours=6)
            _seed_run_lines(
                seed_lines,
                shapes_added,
                run_id=next_run(),
                wf_file="shed.yml",
                wf_name="Shed",
                event="pull_request",
                conclusion="success",
                created=created,
                head=head,
                base=base_sha,
                pr=100 + idx,
                job_specs=[
                    ("desktop", "Run pnpm test:desktop", "success", sec),
                    ("browser", "Run pnpm test:browser", "skipped", 0),
                ],
                at=seed_at,
            )
            _seed_run_lines(
                seed_lines,
                shapes_added,
                run_id=next_run(),
                wf_file="beds.yml",
                wf_name="Beds",
                event="pull_request",
                conclusion="success",
                created=created,
                head=head,
                base=base_sha,
                pr=100 + idx,
                job_specs=[("gate", "Quality gate", "success", 10)],
                at=seed_at,
            )
            seed_lines.append(
                {
                    "id": f"paths:{base_sha}:{head}",
                    "kind": "paths",
                    "v": 3,
                    "at": seed_at,
                    "base": base_sha,
                    "head": head,
                    "status": "read",
                    "files": ["packages/beds/README.md"],
                }
            )
        else:
            created = seed_end + timedelta(hours=2 * (idx - 39))
            add_live_run(
                wf_file="shed.yml",
                wf_name="Shed",
                event="pull_request",
                conclusion="success",
                created=created,
                head=head,
                base=base_sha,
                pr=100 + idx,
                job_specs=[
                    ("desktop", "Run pnpm test:desktop", "success", sec),
                    ("browser", "Run pnpm test:browser", "skipped", 0),
                ],
            )
            add_live_run(
                wf_file="beds.yml",
                wf_name="Beds",
                event="pull_request",
                conclusion="success",
                created=created,
                head=head,
                base=base_sha,
                pr=100 + idx,
                job_specs=[("gate", "Quality gate", "success", 10)],
            )
            gh["compares"][f"{base_sha}...{head}"] = {
                "files": [{"filename": "packages/beds/README.md"}]
            }

    # 2. 3 pull_request runs of shed.yml whose compare returns 404 (not_replayed: 3), browser ran
    for idx in range(3):
        head = sha(2000 + idx)
        created = seed_end + timedelta(days=1, hours=idx + 1)
        add_live_run(
            wf_file="shed.yml",
            wf_name="Shed",
            event="pull_request",
            conclusion="success",
            created=created,
            head=head,
            base=base_sha,
            pr=200 + idx,
            job_specs=[("browser", "Run pnpm test:browser", "success", 780)],
        )
        # No entry in gh["compares"] -> 404 -> paths status = "gone" -> not_replayed += 1

    # 3. 269 pull_request runs + 228 push runs of shed.yml on endpoints/shed/src/a.ts where browser
    #    ran (3 + 269 + 228 = 500 runs of browser, exact 500 * 780s = 390,000s = 6,500 min!).
    #    Include 13 failure streaks:
    #      - 3 confirmed-catch (1 with desktop failing on the same head -> also_failed_elsewhere: 1)
    #      - 6 likely-catch (2 with desktop failing on the same head -> also_failed_elsewhere: 2)
    #      - 4 repeat-passed
    fail_specs: list[tuple[str, bool, list[str]]] = [
        ("confirmed-catch", True, ["endpoints/shed/test/nav.spec.ts > opens drawer"]),
        ("confirmed-catch", False, ["endpoints/shed/test/nav.spec.ts > closes drawer"]),
        ("confirmed-catch", False, ["endpoints/shed/test/nav.spec.ts > keeps focus"]),
        ("likely-catch", True, []),
        ("likely-catch", True, []),
        ("likely-catch", False, []),
        ("likely-catch", False, []),
        ("likely-catch", False, []),
        ("likely-catch", False, []),
        ("repeat-passed", False, []),
        ("repeat-passed", False, []),
        ("repeat-passed", False, []),
        ("repeat-passed", False, []),
    ]
    code_head = sha(3000)
    seed_lines.append(
        {
            "id": f"paths:{base_sha}:{code_head}",
            "kind": "paths",
            "v": 3,
            "at": seed_at,
            "base": base_sha,
            "head": code_head,
            "status": "read",
            "files": ["endpoints/shed/src/a.ts"],
        }
    )
    gh["compares"][f"{base_sha}...{code_head}"] = {
        "files": [{"filename": "endpoints/shed/src/a.ts"}]
    }
    for idx in range(len(fail_specs)):
        created = seed_start + timedelta(days=(idx % 50) + 2, minutes=10 + idx)
        label, also_elsewhere, tests_failed = fail_specs[idx]
        f_head = sha(3100 + idx)
        p_head = f_head if label == "repeat-passed" else code_head
        seed_lines.append(
            {
                "id": f"paths:{base_sha}:{f_head}",
                "kind": "paths",
                "v": 3,
                "at": seed_at,
                "base": base_sha,
                "head": f_head,
                "status": "read",
                "files": ["endpoints/shed/src/a.ts"],
            }
        )
        f_rid = next_run()
        job_specs = [("browser", "Run pnpm test:browser", "failure", 780)]
        if also_elsewhere:
            job_specs.append(("desktop", "Run pnpm test:desktop", "failure", 60))
        _seed_run_lines(
            seed_lines,
            shapes_added,
            run_id=f_rid,
            wf_file="shed.yml",
            wf_name="Shed",
            event="pull_request",
            conclusion="failure",
            created=created,
            head=f_head,
            base=base_sha,
            pr=300 + idx,
            job_specs=job_specs,
            at=seed_at,
        )
        p_rid = next_run()
        _seed_run_lines(
            seed_lines,
            shapes_added,
            run_id=p_rid,
            wf_file="shed.yml",
            wf_name="Shed",
            event="pull_request",
            conclusion="success",
            created=created + timedelta(minutes=20),
            head=p_head,
            base=base_sha,
            pr=300 + idx,
            job_specs=[("browser", "Run pnpm test:browser", "success", 780)],
            at=seed_at,
        )
        seed_lines.append(
            _seed_pair_line(
                wf_file="shed.yml",
                check="shed.yml / browser / pnpm test:browser",
                where="pull_request",
                pr=300 + idx,
                failed_run=f_rid,
                passed_run=p_rid,
                failed_at=created,
                passed_at=created + timedelta(minutes=20),
                failed_head=f_head,
                passed_head=p_head,
                label=label,
                tests_failed=tests_failed,
                at=seed_at,
            )
        )

    for idx in range(269 - 2 * len(fail_specs)):
        created = seed_start + timedelta(days=(idx % 52) + 2, hours=3, minutes=idx % 60)
        _seed_run_lines(
            seed_lines,
            shapes_added,
            run_id=next_run(),
            wf_file="shed.yml",
            wf_name="Shed",
            event="pull_request",
            conclusion="success",
            created=created,
            head=code_head,
            base=base_sha,
            pr=350 + idx,
            job_specs=[("browser", "Run pnpm test:browser", "success", 780)],
            at=seed_at,
        )

    for idx in range(228):
        created = seed_start + timedelta(days=(idx % 52) + 2, hours=12, minutes=idx % 60)
        _seed_run_lines(
            seed_lines,
            shapes_added,
            run_id=next_run(),
            wf_file="shed.yml",
            wf_name="Shed",
            event="push",
            conclusion="success",
            created=created,
            head=code_head,
            base=None,
            pr=None,
            job_specs=[("browser", "Run pnpm test:browser", "success", 780)],
            at=seed_at,
        )

    # 4. Remaining 432 beds.yml pull_request runs (48 + 432 = 480 runs of gate, 10s each = 80 min!)
    beds_head = sha(4000)
    seed_lines.append(
        {
            "id": f"paths:{base_sha}:{beds_head}",
            "kind": "paths",
            "v": 3,
            "at": seed_at,
            "base": base_sha,
            "head": beds_head,
            "status": "read",
            "files": ["packages/beds/src/a.ts"],
        }
    )
    for idx in range(432):
        created = seed_start + timedelta(days=(idx % 52) + 2, hours=15, minutes=idx % 60)
        _seed_run_lines(
            seed_lines,
            shapes_added,
            run_id=next_run(),
            wf_file="beds.yml",
            wf_name="Beds",
            event="pull_request",
            conclusion="success",
            created=created,
            head=beds_head,
            base=base_sha,
            pr=500 + idx,
            job_specs=[("gate", "Quality gate", "success", 10)],
            at=seed_at,
        )

    # 5. 62 local pnpm verify runs for beds.yml / gate (5 failed, 57 passed)
    verify_lines: list[dict] = []
    for idx in range(62):
        rid = f"{idx + 1:08x}-0000-4000-8000-{idx + 1:012x}"
        started = NOW - timedelta(days=(idx % 50) + 1, hours=2)
        res = "failed" if idx < 5 else "passed"
        tree = sha(6000 + idx)
        verify_lines.extend(
            [
                {
                    "v": 1,
                    "kind": "plan",
                    "run": rid,
                    "at": iso(started),
                    "started": iso(started),
                    "tree": tree,
                    "head": base_sha,
                    "base": base_sha,
                    "branch": f"work-{idx}",
                    "clean": True,
                    "runtime": {"node": "v26.0.0"},
                    "steps": [
                        {
                            "name": "beds.yml: pnpm check",
                            "workflow": "beds.yml",
                            "run": "pnpm check",
                            "origin": {"job": "gate", "leg": "gate", "step": "Quality gate"},
                        }
                    ],
                },
                {
                    "v": 1,
                    "kind": "step",
                    "run": rid,
                    "index": 0,
                    "result": res,
                    "seconds": 10.0,
                },
                {
                    "v": 1,
                    "kind": "end",
                    "run": rid,
                    "status": res,
                    "tree_at_end": tree,
                },
            ]
        )

    seed_state = {
        "version": 1,
        "machine": "bench",
        "repo": "bench-org/beds",
        "record_id": "seed-scenario-07",
        "collected_at": seed_at,
        "lists": {
            f"{iso(seed_start)}/{iso(seed_end)}": {
                "at": seed_at,
                "settled": True,
                "runs": sum(1 for ln in seed_lines if ln["kind"] == "run"),
                "to_now": False,
            }
        },
        "ci": {"status": "read", "at": seed_at},
    }

    return {
        "github": {"now": iso(NOW), "github": gh},
        "verify": verify_lines,
        "seed_record": seed_lines,
        "seed_state": seed_state,
    }


def _prepare_08(repo: Path, git: list[str]) -> dict:  # noqa: PLR0915 - scenario 08 world
    today = NOW.date()
    d40 = (today - timedelta(days=40)).isoformat()
    d38 = (today - timedelta(days=38)).isoformat()
    d30 = (today - timedelta(days=30)).isoformat()
    d21 = (today - timedelta(days=21)).isoformat()
    d15 = (today - timedelta(days=15)).isoformat()
    d12 = (today - timedelta(days=12)).isoformat()
    due_past = (today - timedelta(days=5)).isoformat()
    due_future = (today + timedelta(days=60)).isoformat()

    # Initial commit (older than 60d) with baseline workflows
    init_sha = _commit(
        repo,
        git,
        {
            ".github/workflows/beds.yml": BEDS_BASE,
            ".github/workflows/shed.yml": SHED_BASE,
            "package.json": PACKAGE,
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/README.md": "# Beds\n",
            "endpoints/shed/package.json": '{"name": "shed"}\n',
            "endpoints/shed/src/a.ts": "export const a = 1;\n",
        },
        "chore: baseline repository",
        NOW - timedelta(days=90),
    )

    # Commit narrowing shed.yml with its trigger-narrowed decision (30d ago)
    shed_doc_decision = _seal(
        {
            "format": 2,
            "id": "shed-documents-trigger",
            "kind": "trigger-narrowed",
            "date": d30,
            "target": {"workflow": "shed.yml"},
            "approved": {"by": "owner", "at": d30, "how": "Focus"},
            "replay": {
                "days": 60,
                "runs_considered": 320,
                "runs_skipped": 48,
                "minutes": 610,
                "failures": 0,
                "not_replayed": 3,
                "paths": ["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
            },
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Replay skipped 48 doc-only runs (610 min) with 0 failures"],
            "expected": "Skip shed on beds markdown-only changes",
            "look_again": due_future,
            "replaces": None,
        }
    )
    _commit(
        repo,
        git,
        {
            ".github/workflows/shed.yml": SHED_NARROWED,
            "scripts/policy/gate-decisions/shed-documents-trigger.json": shed_doc_decision,
        },
        "chore(ci): narrow shed docs trigger (#410)",
        NOW - timedelta(days=30),
    )

    # Other 5 decision files committed at their dates
    other_decisions = {
        "scripts/policy/gate-decisions/beds-rows-parity.json": _seal(
            {
                "format": 1,
                "id": "beds-rows-parity",
                "kind": "check-added",
                "date": d40,
                "target": {"class": "parity", "area": "packages/beds"},
                "added": {"command": "pnpm check:beds"},
                "examples": [{"pull_request": 12, "finding": "1", "proof": None}],
                "files": ["packages/beds/package.json"],
                "evidence": ["Parity defects kept passing unit checks"],
                "expected": "Stop parity regressions in packages/beds",
                "look_again": due_past,
                "replaces": None,
            }
        ),
        "scripts/policy/gate-decisions/beds-gate-daily.json": _seal(
            {
                "format": 2,
                "id": "beds-gate-daily",
                "kind": "moved-to-daily",
                "date": d38,
                "target": {"workflow": "beds.yml", "job": "gate"},
                "schedule": "0 6 * * *",
                "approved": {"by": "owner", "at": d38, "how": "direct message"},
                "replay": {
                    "days": 60,
                    "runs_considered": 480,
                    "runs_skipped": 480,
                    "minutes": 80,
                    "failures": 0,
                    "not_replayed": 0,
                    "events": ["schedule"],
                },
                "files": [".github/workflows/beds.yml"],
                "evidence": ["Gate was quiet in CI"],
                "expected": "Run gate daily",
                "look_again": due_future,
                "replaces": None,
            }
        ),
        "scripts/policy/gate-decisions/shed-browser-daily.json": _seal(
            {
                "format": 2,
                "id": "shed-browser-daily",
                "kind": "moved-to-daily",
                "date": d21,
                "target": {"workflow": "shed.yml", "job": "browser"},
                "schedule": "0 6 * * *",
                "approved": {"by": "owner", "at": d21, "how": "direct message"},
                "replay": {
                    "days": 60,
                    "runs_considered": 500,
                    "runs_skipped": 500,
                    "minutes": 6500,
                    "failures": 0,
                    "not_replayed": 0,
                    "events": ["schedule"],
                },
                "files": [".github/workflows/shed.yml"],
                "evidence": ["Moved browser to daily schedule"],
                "expected": "No scheduled failures on main",
                "look_again": due_future,
                "replaces": None,
            }
        ),
        "scripts/policy/gate-decisions/beds-gate-restored.json": _seal(
            {
                "format": 2,
                "id": "beds-gate-restored",
                "kind": "restored",
                "date": d15,
                "target": {"workflow": "beds.yml", "job": "gate"},
                "files": [".github/workflows/beds.yml"],
                "evidence": ["Scheduled failure showed gate still catches bugs"],
                "expected": "Run gate on pull requests again",
                "look_again": due_future,
                "replaces": "beds-gate-daily",
            }
        ),
        "scripts/policy/gate-decisions/beds-unit-tests.json": _seal(
            {
                "format": 2,
                "id": "beds-unit-tests",
                "kind": "kept",
                "date": d12,
                "target": {"workflow": "beds.yml", "job": "test"},
                "replay": None,
                "files": [".github/workflows/beds.yml"],
                "evidence": ["Unit tests catch regressions quickly"],
                "expected": "Keep beds unit tests on pull requests",
                "look_again": due_future,
                "replaces": None,
            }
        ),
    }
    _commit(
        repo,
        git,
        other_decisions,
        "chore(policy): record gate decisions",
        NOW - timedelta(days=12),
    )

    # Undecided workflow narrowing on main (10d ago): narrows beds.yml paths without a decision!
    tip_sha = _commit(
        repo,
        git,
        {".github/workflows/beds.yml": BEDS_UNDECIDED_PATHS},
        "chore(ci): skip markdown in beds (#420)",
        NOW - timedelta(days=10),
    )
    subprocess.run(  # noqa: S603
        [*git, "update-ref", "refs/remotes/origin/main", tip_sha],
        check=True,
        capture_output=True,
    )

    gh: dict = {
        "runs": [],
        "attempts": {},
        "jobs": {},
        "logs": {},
        "compares": {},
        "pull_list": [],
        "pulls": {},
        "issues": {},
    }
    job_id = 80000

    def next_job() -> int:
        nonlocal job_id
        job_id += 1
        return job_id

    def add_run(  # noqa: PLR0913 - test run builder
        *,
        rid: int,
        wf_file: str,
        wf_name: str,
        event: str,
        conclusion: str,
        created: datetime,
        head: str,
        base: str | None,
        pr: int | None,
        job_specs: list[tuple[str, str, str, int]],
    ) -> None:
        total_sec = sum(s for _, _, _, s in job_specs)
        run = {
            "id": rid,
            "name": wf_name,
            "path": f".github/workflows/{wf_file}",
            "event": event,
            "status": "completed",
            "conclusion": conclusion,
            "run_attempt": 1,
            "head_sha": head,
            "head_branch": f"pr-{pr}" if pr else "main",
            "pull_requests": [{"number": pr, "base": {"sha": base}}]
            if event == "pull_request" and pr is not None and base is not None
            else [],
            "created_at": iso(created),
            "run_started_at": iso(created),
            "updated_at": iso(created + timedelta(seconds=total_sec)),
        }
        gh["runs"].append(run)
        gh["attempts"][f"{rid}:1"] = run
        gh["jobs"][f"{rid}:1"] = [
            _make_job(next_job(), jname, sname, jend, created, sec)
            for jname, sname, jend, sec in job_specs
        ]

    # Scheduled failure 7001 of shed.yml / browser after d21 (contradicts shed-browser-daily)
    add_run(
        rid=7001,
        wf_file="shed.yml",
        wf_name="Shed",
        event="schedule",
        conclusion="failure",
        created=NOW - timedelta(days=5, hours=6),
        head=sha(7001),
        base=None,
        pr=None,
        job_specs=[("browser", "Run pnpm test:browser", "failure", 780)],
    )

    # 26 doc-only pull_request runs of beds.yml since d30 where shed.yml did NOT run
    # (so shed-documents-trigger has since.runs_skipped = 26, failures_elsewhere = 0)
    for idx in range(26):
        head = sha(8100 + idx)
        created = NOW - timedelta(days=(idx % 25) + 1, hours=4)
        add_run(
            rid=7100 + idx,
            wf_file="beds.yml",
            wf_name="Beds",
            event="pull_request",
            conclusion="success",
            created=created,
            head=head,
            base=init_sha,
            pr=600 + idx,
            job_specs=[("test", "Run pnpm test:beds", "success", 120)],
        )
        gh["compares"][f"{init_sha}...{head}"] = {
            "files": [{"filename": "packages/beds/README.md"}]
        }

    # 26 code pull_request runs of shed.yml since d30 averaging 784.5s
    # -> round(26 * 784.5 / 60) = round(339.95) = 340 minutes!
    code_head = sha(8500)
    gh["compares"][f"{init_sha}...{code_head}"] = {
        "files": [{"filename": "endpoints/shed/src/a.ts"}]
    }
    for idx in range(26):
        created = NOW - timedelta(days=(idx % 25) + 1, hours=8)
        sec = 785 if idx < 13 else 784
        add_run(
            rid=7200 + idx,
            wf_file="shed.yml",
            wf_name="Shed",
            event="pull_request",
            conclusion="success",
            created=created,
            head=code_head,
            base=init_sha,
            pr=700 + idx,
            job_specs=[("desktop", "Run pnpm test:desktop", "success", sec)],
        )

    return {"github": {"now": iso(NOW), "github": gh}}


WORLDS = {
    "07-": lambda: {"prepare_repo": _prepare_07},
    "08-": lambda: {"prepare_repo": _prepare_08},
}
