"""Unit tests for Phase 4B (lushly-dev/afd#3491): head changed-paths collection,
`gate-outcome-replay`, and full `--by decision` outcome tracking & `undecided` detection."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import subprocess
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from click.testing import CliRunner

from botcore.cli import cli
from botcore.commands.gate_outcome import (
    decisions,
    gate_outcome_collect,
    gate_outcome_replay,
    gate_outcome_report,
    record,
)
from botcore.docs import CORE_DOCS
from botcore.host import TOOL_POLICIES
from tests.test_gate_outcome import CANARY, NOW, Bench, day, iso, sha


@pytest.fixture
def bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Bench:
    return Bench(tmp_path, monkeypatch)


SHED_YML = """\
name: Shed
on:
  pull_request:
    paths:
      - 'endpoints/shed/**'
      - 'packages/beds/**'
  merge_group:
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

BEDS_YML = """\
name: Beds
on:
  pull_request:
    paths:
      - 'packages/beds/**'
  merge_group:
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


def _ok(coro) -> dict:  # noqa: ANN001
    res = asyncio.run(coro)
    assert res.success, res.error
    return res.data


def _refused(coro, code: str):  # noqa: ANN001, ANN202
    res = asyncio.run(coro)
    assert not res.success, res.data
    assert res.error.code == code, res.error
    assert res.error.suggestion
    return res.error


def _seal(entry: dict) -> str:
    content = {k: v for k, v in entry.items() if k != "digest"}
    raw = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return json.dumps({**content, "digest": hashlib.sha256(raw.encode("utf-8")).hexdigest()}) + "\n"


def _git(checkout: Path, *args: str, when: datetime | None = None) -> str:
    env = dict(os.environ)
    if when is not None:
        ts = when.strftime("%Y-%m-%dT%H:%M:%S+0000")
        env["GIT_AUTHOR_DATE"] = ts
        env["GIT_COMMITTER_DATE"] = ts
    done = subprocess.run(  # noqa: S603
        [
            "git",
            "-C",
            str(checkout),
            "-c",
            "user.name=Bench",
            "-c",
            "user.email=bench@example.invalid",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return done.stdout.strip()


def _commit_at(bench: Bench, files: dict[str, str], message: str, when: datetime) -> str:
    for rel, content in files.items():
        path = bench.checkout / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    _git(bench.checkout, "add", "-A")
    _git(bench.checkout, "commit", "-q", "--allow-empty", "-m", message, when=when)
    _git(bench.checkout, "update-ref", "refs/remotes/origin/main", "HEAD")
    return _git(bench.checkout, "rev-parse", "HEAD")


# ── Changed paths per head collection ────────────────────────────────────────


def test_collect_head_paths_resumable_and_no_contents(bench: Bench) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML, ".github/workflows/beds.yml": BEDS_YML})
    r1 = bench.github.add(workflow="shed", created=day(2, hour=10), head=101)
    r2 = bench.github.add(workflow="shed", created=day(2, hour=11), head=102)
    r3 = bench.github.add(workflow="beds", created=day(2, hour=11), head=102)  # shared head!
    assert r1 != r2 != r3
    bench.github.compares[(sha(42), sha(101))] = {
        "files": [
            {"filename": "packages/beds/README.md", "patch": f"+{CANARY}"},
            {
                "filename": "endpoints/shed/src/a.ts",
                "previous_filename": "endpoints/shed/src/old.ts",
            },
        ]
    }
    # sha(102) intentionally missing from compares -> 404 -> status "gone"

    first = _ok(gate_outcome_collect(since_days=7))
    assert first["sources"][0]["status"] == "read"
    raw = (bench.folder() / record.RECORD_FILE).read_text(encoding="utf-8")
    assert CANARY not in raw

    lines, bad = record.parse_lines(raw.encode("utf-8"))
    assert bad == 0
    paths_lines = {ln["head"]: ln for ln in lines if ln["kind"] == "paths"}
    assert set(paths_lines) == {sha(101), sha(102)}
    assert paths_lines[sha(101)]["status"] == "read"
    assert paths_lines[sha(101)]["files"] == [
        "endpoints/shed/src/a.ts",
        "endpoints/shed/src/old.ts",
        "packages/beds/README.md",
    ]
    assert paths_lines[sha(102)]["status"] == "gone"
    assert paths_lines[sha(102)]["files"] == []

    # Second collection makes zero compare requests because both heads are already recorded.
    calls_before = len(bench.github.calls)
    second = _ok(gate_outcome_collect(since_days=7))
    assert second["sources"][0]["added"] == 0
    assert not [c for c in bench.github.calls[calls_before:] if "/compare/" in c]

    # Rebuild preserves previously read paths when GitHub returns 404 later.
    del bench.github.compares[(sha(42), sha(101))]
    _ok(gate_outcome_collect(since_days=7, rebuild=True))
    lines2, _ = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    newest_101 = [ln for ln in lines2 if ln["kind"] == "paths" and ln["head"] == sha(101)][-1]
    assert newest_101["status"] == "read"
    assert "packages/beds/README.md" in newest_101["files"]


def test_collect_head_paths_marks_truncated_at_compare_cap(bench: Bench) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML})
    bench.github.add(workflow="shed", created=day(2), head=201)
    bench.github.compares[(sha(42), sha(201))] = {
        "files": [{"filename": f"docs/file-{i}.md"} for i in range(300)]
    }
    _ok(gate_outcome_collect(since_days=7))
    lines, _ = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    (pline,) = [ln for ln in lines if ln["kind"] == "paths"]
    assert pline["status"] == "read"
    assert pline["truncated"] is True
    assert len(pline["files"]) == 300


# ── gate-outcome-replay validation & refusals ────────────────────────────────


def test_replay_refusals(bench: Bench) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML, ".github/workflows/beds.yml": BEDS_YML})
    # Empty record -> NOT_COLLECTED
    _refused(gate_outcome_replay(workflow="shed.yml", events=["schedule"]), "NOT_COLLECTED")

    bench.github.add(workflow="shed", created=day(2), head=301)
    bench.github.compares[(sha(42), sha(301))] = {"files": [{"filename": "endpoints/shed/a.ts"}]}
    _ok(gate_outcome_collect(since_days=7))

    # Unknown workflow with closest match
    err = _refused(gate_outcome_replay(workflow="shd.yml", events=["schedule"]), "INVALID_INPUT")
    assert "shed.yml" in err.suggestion

    # Unknown job with closest match
    err_job = _refused(
        gate_outcome_replay(workflow="shed.yml", job="browsr", events=["schedule"]), "INVALID_INPUT"
    )
    assert "browser" in err_job.suggestion

    # Unsupported queue globs
    for bad_pat in ("packages/{beds,shed}/**", "packages/beds/a?.ts", "packages/[a-z]/**", "a\\b"):
        err_glob = _refused(
            gate_outcome_replay(workflow="shed.yml", paths=[bad_pat]), "INVALID_INPUT"
        )
        assert "**" in err_glob.suggestion

    # Multiple proposals in one call
    err_two = _refused(
        gate_outcome_replay(workflow="shed.yml", paths=["endpoints/shed/**"], events=["schedule"]),
        "INVALID_INPUT",
    )
    assert "from_branch" in err_two.suggestion

    # Zero proposals
    _refused(gate_outcome_replay(workflow="shed.yml"), "INVALID_INPUT")

    # Bad days / events / empty paths
    _refused(
        gate_outcome_replay(workflow="shed.yml", days=0, events=["schedule"]),
        "VALIDATION_ERROR",
    )
    _refused(gate_outcome_replay(workflow="shed.yml", events=["bogus"]), "VALIDATION_ERROR")
    _refused(gate_outcome_replay(workflow="shed.yml", paths=[]), "VALIDATION_ERROR")

    # from_branch with no diff
    _refused(gate_outcome_replay(workflow="shed.yml", from_branch=True), "INVALID_INPUT")


# ── gate-outcome-replay math, >10% guard, local warning & decision_out ───────


def test_replay_over_ten_percent_unreplayed_omits_totals_and_blocks_draft(bench: Bench) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML})
    for i in range(10):
        bench.github.add(workflow="shed", created=day(2, minute=i), head=400 + i)
        if i < 8:  # 2 of 10 = 20% missing (>10%)
            bench.github.compares[(sha(42), sha(400 + i))] = {
                "files": [{"filename": "packages/beds/README.md"}]
            }
    _ok(gate_outcome_collect(since_days=7))
    data = _ok(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
        )
    )
    assert data["runs_considered"] == 10
    assert data["not_replayed"] == 2
    assert data["runs_skipped"] is None
    assert data["minutes"] is None
    assert data["failures"] is None
    assert data["still_ran"] is None
    assert data["rates"] == "too-few"
    assert any("10%" in w for w in data["warnings"])

    _refused(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**"],
            decision_out="scripts/policy/gate-decisions/shed-narrow.json",
        ),
        "INVALID_INPUT",
    )


def test_replay_truncated_paths_replays_match_and_defers_non_match(bench: Bench) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML})
    # Head 501: 300 files including endpoints/shed/a.ts -> definitely matches, NOT skipped, replayed
    bench.github.add(workflow="shed", created=day(2, minute=1), head=501)
    bench.github.compares[(sha(42), sha(501))] = {
        "files": [{"filename": "endpoints/shed/a.ts"}]
        + [{"filename": f"docs/d{i}.md"} for i in range(299)]
    }
    # Head 502: 300 docs files -> none matches, truncated -> cannot know file #301 -> not_replayed!
    bench.github.add(workflow="shed", created=day(2, minute=2), head=502)
    bench.github.compares[(sha(42), sha(502))] = {
        "files": [{"filename": f"docs/e{i}.md"} for i in range(300)]
    }
    for i in range(18):
        bench.github.add(workflow="shed", created=day(2, minute=10 + i), head=510 + i)
        bench.github.compares[(sha(42), sha(510 + i))] = {
            "files": [{"filename": "packages/beds/README.md"}]
        }
    _ok(gate_outcome_collect(since_days=7))
    data = _ok(gate_outcome_replay(workflow="shed.yml", days=7, paths=["endpoints/shed/**"]))
    assert data["runs_considered"] == 20
    assert data["not_replayed"] == 1  # only head 502; head 501 matched so it was replayed!
    assert data["runs_skipped"] == 18


def test_replay_from_branch_writes_valid_decision_and_refuses_overwrite_or_escape(
    bench: Bench,
) -> None:
    bench.tip({".github/workflows/shed.yml": SHED_YML})
    for i in range(25):
        bench.github.add(workflow="shed", created=day(2, minute=i), minutes=10, head=600 + i)
        fname = "packages/beds/README.md" if i < 5 else "endpoints/shed/src/a.ts"
        bench.github.compares[(sha(42), sha(600 + i))] = {"files": [{"filename": fname}]}
    _ok(gate_outcome_collect(since_days=7))

    # Edit shed.yml in working tree to add markdown exclusion
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.replace(
            "      - 'packages/beds/**'\n",
            "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
        ),
        encoding="utf-8",
    )
    out_rel = "scripts/policy/gate-decisions/shed-docs-narrow.json"
    data = _ok(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True, decision_out=out_rel)
    )
    assert data["proposed"] == {
        "paths": ["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"]
    }
    assert data["runs_skipped"] == 5
    assert data["minutes"] == 50
    assert data["rates"] == "given"
    assert data["written"] == out_rel

    written_path = bench.checkout / out_rel
    assert written_path.is_file()
    entry = json.loads(written_path.read_text(encoding="utf-8"))
    assert decisions.problem(written_path.name, entry) is None
    assert entry["kind"] == "trigger-narrowed"
    assert entry["replay"]["runs_skipped"] == 5
    assert entry["replay"]["minutes"] == 50

    # Refuses overwriting existing file and path outside repo
    _refused(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True, decision_out=out_rel),
        "INVALID_INPUT",
    )
    _refused(
        gate_outcome_replay(
            workflow="shed.yml", days=7, from_branch=True, decision_out="../escape.json"
        ),
        "INVALID_INPUT",
    )


def test_replay_warns_when_moving_workflow_without_schedule(bench: Bench) -> None:
    bench.tip({".github/workflows/beds.yml": BEDS_YML})  # no on.schedule!
    bench.github.add(workflow="beds", created=day(2), head=701)
    bench.github.compares[(sha(42), sha(701))] = {"files": [{"filename": "packages/beds/a.ts"}]}
    _ok(gate_outcome_collect(since_days=7))
    data = _ok(gate_outcome_replay(workflow="beds.yml", days=7, events=["schedule"]))
    assert any("on.schedule" in w for w in data["warnings"])
    assert data["local"] == "absent"


# ── Full --by decision tracking (contradiction, retry, undecided, due) ───────


def test_decision_contradicted_only_when_scheduled_failure_does_not_pass_on_retry(
    bench: Bench,
) -> None:
    d10 = (NOW.date() - timedelta(days=10)).isoformat()
    future = (NOW.date() + timedelta(days=60)).isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-browser-daily",
            "kind": "moved-to-daily",
            "date": d10,
            "target": {"workflow": "shed.yml", "job": "browser"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": d10, "how": "direct message"},
            "replay": {
                "days": 60,
                "runs_considered": 100,
                "runs_skipped": 100,
                "minutes": 500,
                "events": ["schedule"],
            },
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Quiet in CI"],
            "expected": "No scheduled failures",
            "look_again": future,
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/shed.yml": SHED_YML,
            "scripts/policy/gate-decisions/shed-browser-daily.json": dec,
        },
        "chore: move shed browser to daily",
        NOW - timedelta(days=10),
    )

    def make_jobs(workflow, conclusion, created, minutes, attempt):  # noqa: ANN001
        end = created + timedelta(minutes=minutes)
        return [
            {
                "name": "browser",
                "conclusion": conclusion,
                "status": "completed",
                "started_at": iso(created),
                "completed_at": iso(end),
                "labels": ["ubuntu-latest"],
                "steps": [
                    {
                        "name": "Run pnpm test:browser",
                        "number": 1,
                        "conclusion": conclusion,
                        "started_at": iso(created),
                        "completed_at": iso(end),
                    }
                ],
            }
        ]

    bench.github.make_jobs = make_jobs

    # 1. Scheduled run that failed on attempt 1 and PASSED on attempt 2 -> NOT contradicted!
    bench.github.add(
        workflow="shed",
        event="schedule",
        conclusion="success",
        created=day(4),
        head=801,
        earlier=("failure",),
    )
    # 2. Failed run on head 802 + passing scheduled run on same head 802 -> NOT contradicted!
    bench.github.add(
        workflow="shed", event="schedule", conclusion="failure", created=day(3, hour=6), head=802
    )
    bench.github.add(
        workflow="shed", event="schedule", conclusion="success", created=day(3, hour=7), head=802
    )
    _ok(gate_outcome_collect(since_days=14))

    rep1 = _ok(gate_outcome_report(days=30, by="decision"))
    (row1,) = rep1["rows"]
    assert row1["state"] == "holding"
    assert row1["scheduled_failures"] == 0
    assert "contradicted_by" not in row1

    # 3. Unretried scheduled failure on head 803 -> CONTRADICTED!
    bad_run = bench.github.add(
        workflow="shed", event="schedule", conclusion="failure", created=day(1, hour=6), head=803
    )
    _ok(gate_outcome_collect(since_days=14, rebuild=True))
    rep2 = _ok(gate_outcome_report(days=30, by="decision"))
    (row2,) = rep2["rows"]
    assert row2["state"] == "contradicted"
    assert row2["scheduled_failures"] == 1
    assert row2["contradicted_by"]["run"] == bad_run
    assert rep2["totals"]["contradicted"] == 1


def test_undecided_detects_uncovered_narrowing_and_ignores_covered(bench: Bench) -> None:
    _commit_at(
        bench,
        {".github/workflows/beds.yml": BEDS_YML, ".github/workflows/shed.yml": SHED_YML},
        "chore: initial workflows",
        NOW - timedelta(days=40),
    )
    d20 = (NOW.date() - timedelta(days=20)).isoformat()
    future = (NOW.date() + timedelta(days=60)).isoformat()
    shed_dec = _seal(
        {
            "format": 2,
            "id": "shed-narrow",
            "kind": "trigger-narrowed",
            "date": d20,
            "target": {"workflow": "shed.yml"},
            "approved": {"by": "owner", "at": d20, "how": "Focus"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Narrowed shed"],
            "expected": "Skip md",
            "look_again": future,
            "replaces": None,
        }
    )
    # Covered narrowing of shed.yml
    _commit_at(
        bench,
        {
            ".github/workflows/shed.yml": SHED_YML.replace(
                "      - 'packages/beds/**'\n",
                "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
            ),
            "scripts/policy/gate-decisions/shed-narrow.json": shed_dec,
        },
        "chore: narrow shed with decision",
        NOW - timedelta(days=20),
    )
    # Uncovered narrowing of beds.yml (adds negation without any decision)
    _commit_at(
        bench,
        {
            ".github/workflows/beds.yml": BEDS_YML.replace(
                "      - 'packages/beds/**'\n",
                "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
            )
        },
        "chore: narrow beds without decision",
        NOW - timedelta(days=5),
    )

    rep = _ok(gate_outcome_report(days=30, by="decision"))
    assert len(rep["undecided"]) == 1
    assert rep["undecided"][0]["workflow"] == "beds.yml"
    assert "paths" in rep["undecided"][0]["change"]
    assert rep["totals"]["undecided"] == 1


# ── Surface registration (CLI, host policy, docs) ────────────────────────────


def test_replay_registered_on_cli_host_and_docs() -> None:
    assert "gate_outcome_replay" in TOOL_POLICIES
    policy = TOOL_POLICIES["gate_outcome_replay"]
    assert policy.effects({"workflow": "shed.yml"}) == ("subprocess",)
    assert policy.effects({"workflow": "shed.yml", "decision_out": "a.json"}) == (
        "subprocess",
        "source-write",
    )
    assert "gate_outcome_replay" in CORE_DOCS["gate-outcome"]
    result = CliRunner().invoke(cli, ["gate-outcome-replay", "--help"])
    assert result.exit_code == 0, result.output
    assert "--from-branch" in result.output
    assert "--decision-out" in result.output


# ── Review regression tests (Pass 1 & Pass 2) ────────────────────────────────


def _seed_workflows(bench: Bench) -> str:
    bench.tip({".github/workflows/shed.yml": SHED_YML, ".github/workflows/beds.yml": BEDS_YML})
    return sha(42)


def _add_ci(  # noqa: PLR0913 - test run helper
    bench: Bench,
    *,
    workflow: str,
    event: str,
    head_num: int,
    created: datetime,
    conclusion: str = "success",
    files: list[str] | None = None,
    jobs: list[dict] | None = None,
    earlier: tuple[str, ...] = (),
    minutes: float = 10,
) -> int:
    wf_stem = workflow.removesuffix(".yml")
    rid = bench.github.add(
        workflow=wf_stem,
        event=event,
        conclusion=conclusion,
        created=created,
        head=head_num,
        earlier=earlier,
        minutes=minutes,
    )
    if event == "merge_group":
        bench.github.runs[rid]["head_branch"] = f"gh-readonly-queue/main/pr-7-{sha(42)}"
        for att_n in range(1, bench.github.runs[rid]["run_attempt"] + 1):
            if (rid, att_n) in bench.github.attempts:
                bench.github.attempts[(rid, att_n)]["head_branch"] = (
                    f"gh-readonly-queue/main/pr-7-{sha(42)}"
                )
    if files is not None:
        bench.github.compares[(sha(42), sha(head_num))] = {
            "files": [{"filename": f} for f in files]
        }
    if jobs is not None:
        att = bench.github.runs[rid]["run_attempt"]
        bench.github.jobs[(rid, att)] = jobs
    return rid


def test_reg_01_undecided_parity_and_scope(bench: Bench) -> None:
    """Findings #1/#12/#13: widening `if:` is not flagged, `paths-ignore` `!`-removal is flagged,
    renamed jobs with event `if:` are flagged, and older/superseded or check-only decisions never
    hide a new job/workflow narrowing."""
    from botcore.commands.gate_outcome.report_decisions import (
        _diff_workflow_narrowings,
        _parse_workflow_full,
    )

    wf_sched = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  j:\n    if: github.event_name == 'schedule'\n    steps:\n      - run: echo hi\n"
    )
    wf_wide = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  j:\n    if: github.event_name == 'schedule' || "
        "github.event_name == 'pull_request'\n"
        "    steps:\n      - run: echo hi\n"
    )
    assert wf_sched is not None and wf_wide is not None
    assert _diff_workflow_narrowings(wf_sched, wf_wide) == []

    wf_ign_before = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n    paths-ignore:\n"
        "      - '**/*.md'\n      - '!README.md'\n"
        "jobs:\n  j:\n    steps:\n      - run: echo hi\n"
    )
    wf_ign_after = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n    paths-ignore:\n      - '**/*.md'\n"
        "jobs:\n  j:\n    steps:\n      - run: echo hi\n"
    )
    assert wf_ign_before is not None and wf_ign_after is not None
    ign_diffs = _diff_workflow_narrowings(wf_ign_before, wf_ign_after)
    assert len(ign_diffs) == 1 and "!README.md" in ign_diffs[0][0]

    wf_ren_before = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  old_job:\n    steps:\n      - run: echo hi\n"
    )
    wf_ren_after = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  new_job:\n    if: github.event_name == 'schedule'\n"
        "    steps:\n      - run: echo hi\n"
    )
    assert wf_ren_before is not None and wf_ren_after is not None
    assert len(_diff_workflow_narrowings(wf_ren_before, wf_ren_after)) == 1

    _seed_workflows(bench)
    old_dec = _seal(
        {
            "format": 2,
            "id": "beds-old-narrow",
            "kind": "trigger-narrowed",
            "date": (NOW - timedelta(days=20)).date().isoformat(),
            "target": {"workflow": "beds.yml"},
            "approved": {
                "by": "owner",
                "at": (NOW - timedelta(days=20)).date().isoformat(),
                "how": "direct",
            },
            "replay": None,
            "files": [".github/workflows/beds.yml"],
            "evidence": ["Older narrowing"],
            "expected": "Skip old path",
            "look_again": (NOW + timedelta(days=30)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/beds-old-narrow.json": old_dec},
        "chore: older decision",
        NOW - timedelta(days=20),
    )
    _commit_at(
        bench,
        {
            ".github/workflows/beds.yml": BEDS_YML.replace(
                "      - 'packages/beds/**'\n",
                "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
            )
        },
        "chore: second narrowing without decision",
        NOW - timedelta(days=4),
    )
    check_dec = _seal(
        {
            "format": 2,
            "id": "shed-check-only",
            "kind": "moved-to-daily",
            "date": (NOW - timedelta(days=3)).date().isoformat(),
            "target": {"workflow": "shed.yml", "job": "browser", "check": "Run browser"},
            "schedule": "0 6 * * *",
            "approved": {
                "by": "owner",
                "at": (NOW - timedelta(days=3)).date().isoformat(),
                "how": "direct",
            },
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Step only"],
            "expected": "Step only",
            "look_again": (NOW + timedelta(days=30)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/shed.yml": SHED_YML.replace(
                "  browser:\n    runs-on: ubuntu-latest\n",
                "  browser:\n    runs-on: ubuntu-latest\n    if: github.event_name == 'schedule'\n",
            ),
            "scripts/policy/gate-decisions/shed-check-only.json": check_dec,
        },
        "chore: job narrowing with check-only decision",
        NOW - timedelta(days=3),
    )
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    undecided_wfs = {u["workflow"] for u in rep["undecided"]}
    assert "beds.yml" in undecided_wfs
    assert "shed.yml" in undecided_wfs


def test_reg_02_effective_job_events_ast(bench: Bench) -> None:
    """Finding #2: `_effective_job_events` evaluates negated groups, `github.event.schedule`,
    and opaque atoms accurately, and `from_branch` fails closed on dynamic event refs."""
    from botcore.commands.gate_outcome.replay import _effective_job_events, parse_workflow_trigger

    wf_neg = parse_workflow_trigger(
        "name: Neg\non:\n  pull_request:\n  merge_group:\n  push:\n  schedule:\n"
        "    - cron: '17 6 * * 0'\n"
        "jobs:\n"
        "  a:\n"
        "    if: ${{ !(github.event_name == 'pull_request' || "
        "github.event_name == 'merge_group') }}\n"
        "    steps:\n      - run: echo a\n"
        "  b:\n"
        "    if: needs.queue.outputs.run == 'true' && "
        "(github.event.schedule == '17 6 * * 0' || github.event_name == 'workflow_dispatch')\n"
        "    steps:\n      - run: echo b\n"
        "  c:\n"
        "    if: contains(github.event_name, 'pull')\n"
        "    steps:\n      - run: echo c\n"
    )
    assert wf_neg is not None
    assert _effective_job_events(wf_neg, "a") == frozenset({"push", "schedule"})
    assert _effective_job_events(wf_neg, "b") == frozenset({"schedule"})
    assert _effective_job_events(wf_neg, "c") is None

    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=201,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.replace(
            "  browser:\n    runs-on: ubuntu-latest\n",
            "  browser:\n    runs-on: ubuntu-latest\n"
            "    if: contains(github.event_name, 'sched')\n",
        ),
        encoding="utf-8",
    )
    _refused(
        gate_outcome_replay(workflow="shed.yml", job="browser", from_branch=True), "INVALID_INPUT"
    )


def test_reg_03_decision_out_node_script_and_draft_guards(bench: Bench) -> None:
    """Findings #3/#10/#16/#17: real `scripts/gate-decisions.mjs` subprocess path works with
    `--look-again 90d`, warns on `pending-owner`, `gate-decisions.mjs check` refuses the draft,
    `moved-to-daily` without `on.schedule` is refused, and symlinks / outside-folder paths are
    rejected."""
    import shutil

    repo_root = Path(__file__).resolve().parents[3]
    scripts_src = repo_root / "scripts"
    assert (scripts_src / "gate-decisions.mjs").is_file()

    _seed_workflows(bench)
    scripts_dst = bench.checkout / "scripts"
    scripts_dst.mkdir(parents=True, exist_ok=True)
    for name in (
        "gate-decisions.mjs",
        "gate-decisions-workflows.mjs",
        "gate-decisions-base.mjs",
        "findings-lists.mjs",
        "found-by.mjs",
        "commit-credit.mjs",
    ):
        shutil.copy2(scripts_src / name, scripts_dst / name)
    decisions_dir = bench.checkout / "scripts/policy/gate-decisions"
    decisions_dir.mkdir(parents=True, exist_ok=True)
    (decisions_dir / "README.md").write_text("# Decisions\n", encoding="utf-8")
    _commit_at(bench, {}, "chore: seed scripts", NOW - timedelta(days=50))

    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=210,
        created=NOW - timedelta(days=2),
        files=["packages/beds/README.md"],
    )
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=211,
        created=NOW - timedelta(days=2),
        files=["packages/beds/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    out_rel = "scripts/policy/gate-decisions/shed-node-draft.json"
    data = _ok(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
            decision_out=out_rel,
        )
    )
    assert data["written"] == out_rel
    assert any("pending-owner" in w for w in data["warnings"])
    draft_path = bench.checkout / out_rel
    assert draft_path.is_file()
    saved = json.loads(draft_path.read_text(encoding="utf-8"))
    assert saved["approved"]["by"] == "pending-owner"
    assert saved["replay"]["runs_skipped"] == 1

    node = shutil.which("node")
    assert node is not None
    checked = subprocess.run(  # noqa: S603
        [node, "scripts/gate-decisions.mjs", "check"],
        cwd=bench.checkout,
        capture_output=True,
        text=True,
        check=False,
    )
    assert checked.returncode == 1
    assert "pending-owner" in checked.stderr

    err = _refused(
        gate_outcome_replay(
            workflow="beds.yml",
            days=7,
            events=["schedule"],
            decision_out="scripts/policy/gate-decisions/beds-daily-bad.json",
        ),
        "INVALID_INPUT",
    )
    assert "schedule" in err.message.lower()

    _refused(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**"],
            decision_out="other-dir/shed-draft.json",
        ),
        "INVALID_INPUT",
    )

    link = decisions_dir / "dangling-draft.json"
    link.symlink_to(bench.checkout / "nonexistent-target.json")
    sym_err = _refused(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**"],
            decision_out="scripts/policy/gate-decisions/dangling-draft.json",
        ),
        "INVALID_INPUT",
    )
    assert "symbolic link" in sym_err.message.lower()


def test_reg_04_head_paths_422_unreadable_continues(bench: Bench) -> None:
    """Finding #4: HTTP 422 on one `compare/{base}...{head}` records `status: unreadable` and
    continues collecting remaining heads instead of stalling `paths_left`."""
    from botcore.commands.gate_outcome import github

    base = _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=220,
        created=NOW - timedelta(days=1),
        files=None,
    )
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=221,
        created=NOW - timedelta(days=2),
        files=["endpoints/shed/src/a.ts"],
    )
    orig_call = bench.github.call
    h_bad, h_good = sha(220), sha(221)

    def call_with_422(endpoint: str, *args: object, **kwargs: object):
        if f"/compare/{base}...{h_bad}" in endpoint:
            return github.Answer(422, None, "No common ancestor")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", call_with_422)
    res = _ok(gate_outcome_collect(since_days=7))
    assert res["sources"][0]["status"] == "read"
    lines, bad = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    assert bad == 0
    paths_by_id = {ln["id"]: ln for ln in lines if ln["kind"] == "paths"}
    assert paths_by_id[f"paths:{base}:{h_bad}"]["status"] == "unreadable"
    assert paths_by_id[f"paths:{base}:{h_good}"]["status"] == "read"


def test_reg_05_moved_to_daily_path_filtered_missing_paths(bench: Bench) -> None:
    """Finding #5: `_enrich_moved_or_retired` does not count missing/gone paths as skipped runs
    for a path-filtered workflow."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=10)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-browser-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "job": "browser"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 60,
                "runs_considered": 100,
                "runs_skipped": 100,
                "minutes": 500,
                "failures": 0,
                "not_replayed": 0,
                "events": ["schedule"],
            },
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Quiet"],
            "expected": "Save CI",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/shed-browser-daily.json": dec},
        "chore: add moved-to-daily",
        NOW - timedelta(days=10),
    )
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=230,
        created=NOW - timedelta(days=3),
        files=None,
    )
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=231,
        created=NOW - timedelta(days=2),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=14))
    rep = _ok(gate_outcome_report(days=14, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "shed-browser-daily")
    assert row["since"]["runs_skipped"] == 1


def test_reg_06_glob_double_star_segment_start() -> None:
    """Findings #6/#18: `_glob` only collapses `**/` at start or after `/`, matching suites.mjs."""
    from botcore.commands.gate_outcome.checks import path_matches

    assert path_matches("foobar", ["foo**/bar"]) is False
    assert path_matches("foo/bar", ["foo**/bar"]) is True
    assert path_matches("packages/beds/a.md", ["packages/beds/**/*.md"]) is True
    assert path_matches("packages/beds/sub/a.md", ["packages/beds/**/*.md"]) is True


def test_reg_07_check_target_respects_job_matcher(bench: Bench) -> None:
    """Finding #7: `_target_outcome_in_run` filters step fallback by `job_matcher`."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-desktop-check",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "job": "desktop", "check": "Shared step"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Check moved"],
            "expected": "No scheduled failures",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/shed-desktop-check.json": dec},
        "chore: check decision",
        NOW - timedelta(days=5),
    )
    # `browser` sorts first and passes "Shared step"; target `desktop` fails "Shared step".
    _add_ci(
        bench,
        workflow="shed.yml",
        event="schedule",
        head_num=240,
        created=NOW - timedelta(days=1),
        conclusion="failure",
        jobs=[
            {
                "id": 9101,
                "name": "browser",
                "conclusion": "success",
                "started_at": iso(NOW - timedelta(days=1)),
                "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=30)),
                "steps": [{"name": "Shared step", "conclusion": "success"}],
            },
            {
                "id": 9102,
                "name": "desktop",
                "conclusion": "failure",
                "started_at": iso(NOW - timedelta(days=1)),
                "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=30)),
                "steps": [{"name": "Shared step", "conclusion": "failure"}],
            },
        ],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=7, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "shed-desktop-check")
    assert row["state"] == "contradicted"
    assert row["scheduled_failures"] == 1


def test_reg_08_quiet_ci_warning_checks_earlier_attempts(bench: Bench) -> None:
    """Finding #8: a CI run that failed on attempt 1 and passed on attempt 2 must NOT emit
    the false 'never failed in CI' warning when local verify has failures."""
    from botcore.commands.gate_outcome import runs as runs_mod
    from tests.test_gate_outcome import REPO

    base = _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=250,
        created=NOW - timedelta(days=2),
        conclusion="success",
        earlier=("failure",),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    rdir = runs_mod.runs_dir(REPO)
    assert rdir is not None
    rdir.mkdir(parents=True, exist_ok=True)
    run_uuid = "11111111-1111-4111-8111-111111111111"
    tree = sha(251)
    (rdir / runs_mod.RUNS_FILE).write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "v": 1,
                        "kind": "plan",
                        "run": run_uuid,
                        "at": iso(NOW - timedelta(days=1)),
                        "started": iso(NOW - timedelta(days=1)),
                        "tree": tree,
                        "head": sha(250),
                        "base": base,
                        "branch": "work",
                        "clean": True,
                        "runtime": {"node": "v26.0.0"},
                        "steps": [
                            {
                                "name": "shed.yml: pnpm test:desktop",
                                "workflow": "shed.yml",
                                "run": "pnpm test:desktop",
                                "origin": {"job": "desktop", "leg": "desktop", "step": "desktop"},
                            }
                        ],
                    }
                ),
                json.dumps(
                    {
                        "v": 1,
                        "kind": "step",
                        "run": run_uuid,
                        "index": 0,
                        "result": "failed",
                        "seconds": 10.0,
                    }
                ),
                json.dumps(
                    {
                        "v": 1,
                        "kind": "end",
                        "run": run_uuid,
                        "status": "failed",
                        "tree_at_end": tree,
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    _ok(gate_outcome_collect(since_days=7, sources=["runs"]))
    data = _ok(gate_outcome_replay(workflow="shed.yml", days=7, paths=["endpoints/shed/**"]))
    assert data["local"] == {"runs": 1, "failed": 1}
    assert not any("never failed in CI" in w for w in data["warnings"])


def test_reg_09_from_branch_paths_ignore_refusal(bench: Bench) -> None:
    """Finding #9: `from_branch` explicitly refuses `paths-ignore` edits and suggests `paths`."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=260,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.replace(
            "  merge_group:\n",
            "    paths-ignore:\n      - '**/*.md'\n  merge_group:\n",
        ),
        encoding="utf-8",
    )
    err = _refused(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True), "INVALID_INPUT"
    )
    assert "paths-ignore" in err.message


def test_reg_11_queue_gated_merge_group_replay_and_since(bench: Bench) -> None:
    """Finding #11 (BLOCKER): queue-gated path-filtered workflow on `merge_group` — replay skips
    already-skipped merge_group runs and excludes `queue` seconds; `since` counts queue-only
    merge_group skips as saved runs."""
    queue_wf_before = """name: QueueShed
on:
  pull_request:
    paths:
      - 'endpoints/shed/**'
      - 'packages/beds/**'
  merge_group:
jobs:
  queue:
    name: Merge queue paths
    uses: ./.github/workflows/queue.yml
    with:
      workflow: qshed.yml
  unit:
    name: Unit
    needs: queue
    if: needs.queue.outputs.run == 'true'
    steps:
      - name: Run unit
        run: pnpm test:unit
"""
    queue_wf_after = queue_wf_before.replace(
        "      - 'packages/beds/**'\n",
        "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/qshed.yml": queue_wf_before},
        "ci: add queue-gated qshed",
        NOW - timedelta(days=30),
    )

    def _mg_jobs(jid_base: int, when: datetime, *, unit_ran: bool) -> list[dict]:
        return [
            {
                "id": jid_base,
                "name": "Merge queue paths / Merge queue paths",
                "conclusion": "success",
                "started_at": iso(when),
                "completed_at": iso(when + timedelta(seconds=20)),
                "steps": [{"name": "Run paths", "conclusion": "success"}],
            },
            {
                "id": jid_base + 1,
                "name": "Unit",
                "conclusion": "success" if unit_ran else "skipped",
                "started_at": iso(when + timedelta(seconds=20)) if unit_ran else None,
                "completed_at": iso(when + timedelta(seconds=620)) if unit_ran else None,
                "steps": [{"name": "Run unit", "conclusion": "success"}] if unit_ran else [],
            },
        ]

    # Run A: queue ran (20s), Unit skipped -> ALREADY skipped under current filter
    _add_ci(
        bench,
        workflow="qshed.yml",
        event="merge_group",
        head_num=270,
        created=NOW - timedelta(days=15),
        files=["README.md"],
        jobs=_mg_jobs(9301, NOW - timedelta(days=15), unit_ran=False),
    )
    # Run B: queue ran (20s) + Unit ran (600s = 10 min) on beds docs -> WOULD skip!
    _add_ci(
        bench,
        workflow="qshed.yml",
        event="merge_group",
        head_num=271,
        created=NOW - timedelta(days=14),
        files=["packages/beds/README.md"],
        jobs=_mg_jobs(9303, NOW - timedelta(days=14), unit_ran=True),
    )
    # Run C: queue ran (20s) + Unit ran (600s) on shed code -> STILL runs!
    _add_ci(
        bench,
        workflow="qshed.yml",
        event="merge_group",
        head_num=272,
        created=NOW - timedelta(days=13),
        files=["endpoints/shed/src/a.ts"],
        jobs=_mg_jobs(9305, NOW - timedelta(days=13), unit_ran=True),
    )
    _ok(gate_outcome_collect(since_days=20))

    rep_play = _ok(
        gate_outcome_replay(
            workflow="qshed.yml",
            days=20,
            paths=["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
        )
    )
    assert rep_play["runs_considered"] == 2
    assert rep_play["runs_skipped"] == 1
    assert rep_play["minutes"] == 10

    dec_day = (NOW - timedelta(days=10)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "qshed-docs-trigger",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "qshed.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 20,
                "runs_considered": 2,
                "runs_skipped": 1,
                "minutes": 10,
                "failures": 0,
                "not_replayed": 0,
                "paths": ["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
            },
            "files": [".github/workflows/qshed.yml"],
            "evidence": ["Replay saved 10m"],
            "expected": "Skip beds docs on merge_group",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/qshed.yml": queue_wf_after,
            "scripts/policy/gate-decisions/qshed-docs-trigger.json": dec,
        },
        "ci: narrow qshed",
        NOW - timedelta(days=10),
    )
    _add_ci(
        bench,
        workflow="qshed.yml",
        event="merge_group",
        head_num=273,
        created=NOW - timedelta(days=2),
        files=["packages/beds/README.md"],
        jobs=_mg_jobs(9307, NOW - timedelta(days=2), unit_ran=False),
    )
    _ok(gate_outcome_collect(since_days=20, rebuild=True))
    rep_dec = _ok(gate_outcome_report(days=20, by="decision"))
    row = next(r for r in rep_dec["rows"] if r["decision"] == "qshed-docs-trigger")
    assert row["since"]["runs_skipped"] == 1
    assert row["since"]["minutes"] == 10


def test_reg_14_trigger_narrowed_unreadable_prior_omits_since(bench: Bench) -> None:
    """Finding #14: when prior workflow cannot be read and new paths have no negation,
    `_enrich_trigger_narrowed` omits `since` instead of counting every change."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=10)).date().isoformat()
    new_wf = (
        "name: BrandNew\non:\n  pull_request:\n    paths:\n      - 'packages/new/**'\n"
        "jobs:\n  test:\n    steps:\n      - run: echo ok\n"
    )
    dec = _seal(
        {
            "format": 2,
            "id": "brandnew-narrow",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "brandnew.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 60,
                "runs_considered": 10,
                "runs_skipped": 5,
                "minutes": 25,
                "failures": 0,
                "not_replayed": 0,
                "paths": ["packages/new/**"],
            },
            "files": [".github/workflows/brandnew.yml"],
            "evidence": ["Narrow"],
            "expected": "Skip unrelated",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/brandnew.yml": new_wf,
            "scripts/policy/gate-decisions/brandnew-narrow.json": dec,
        },
        "ci: create brandnew and decision together",
        NOW - timedelta(days=10),
    )
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=280,
        created=NOW - timedelta(days=2),
        files=["packages/beds/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=14))
    rep = _ok(gate_outcome_report(days=14, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "brandnew-narrow")
    assert "since" not in row


def test_reg_15_folded_days_events_replay(bench: Bench) -> None:
    """Finding #15: workflow-level `events`-only replay uses folded `folded-workflow` lines
    instead of counting them as `not_replayed`."""
    from botcore.commands.gate_outcome import fold as fold_mod

    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=290,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    old_day = (NOW.date() - timedelta(days=200)).isoformat()
    at_s = iso(NOW)
    base_checks = {
        "ran": 10,
        "read": 10,
        "jobs_seen": [],
        "jobs_skipped": [],
        "summaries": {},
    }
    fold_lines = [
        {
            "id": fold_mod.workflow_id(old_day, ".github/workflows/shed.yml", "pull_request"),
            "kind": "folded-workflow",
            "v": record.RULES,
            "at": at_s,
            "day": old_day,
            "workflow": ".github/workflows/shed.yml",
            "event": "pull_request",
            "name": "Shed",
            "named_at": at_s,
            "counts": {
                "passed": 10,
                "failed": 0,
                "cancelled": 0,
                "action_required": 0,
                "skipped": 0,
                "other": 0,
            },
            "wall": 6000.0,
            "heads": [],
            "failed_heads": [],
            "going": [],
            "left_out": 0,
            "ran": 10,
            "with_steps": 10,
            "unreadable_steps": 0,
            "checks": base_checks,
            "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        },
        {
            "id": fold_mod.workflow_id(old_day, ".github/workflows/shed.yml", "schedule"),
            "kind": "folded-workflow",
            "v": record.RULES,
            "at": at_s,
            "day": old_day,
            "workflow": ".github/workflows/shed.yml",
            "event": "schedule",
            "name": "Shed",
            "named_at": at_s,
            "counts": {
                "passed": 2,
                "failed": 0,
                "cancelled": 0,
                "action_required": 0,
                "skipped": 0,
                "other": 0,
            },
            "wall": 1200.0,
            "heads": [],
            "failed_heads": [],
            "going": [],
            "left_out": 0,
            "ran": 2,
            "with_steps": 2,
            "unreadable_steps": 0,
            "checks": {**base_checks, "ran": 2, "read": 2},
            "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        },
    ]
    rec_path = bench.folder() / record.RECORD_FILE
    with rec_path.open("a", encoding="utf-8") as fh:
        for fl in fold_lines:
            fh.write(json.dumps(fl) + "\n")

    data = _ok(gate_outcome_replay(workflow="shed.yml", days=220, events=["schedule"]))
    assert data["not_replayed"] == 0
    assert data["runs_considered"] == 13
    assert data["runs_skipped"] == 11
    assert data["minutes"] >= 100


def test_reg_19_contradiction_checks_all_attempts(bench: Bench) -> None:
    """Finding #19: a scheduled run that passed on attempt 1 and failed on attempt 2 is NOT
    marked contradicted because the same commit passed on another attempt."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-browser-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "job": "browser"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Quiet"],
            "expected": "No scheduled failures",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/shed-browser-daily.json": dec},
        "chore: add moved-to-daily",
        NOW - timedelta(days=5),
    )
    rid = _add_ci(
        bench,
        workflow="shed.yml",
        event="schedule",
        head_num=295,
        created=NOW - timedelta(days=1),
        conclusion="failure",
        earlier=("success",),
        jobs=[
            {
                "id": 9402,
                "name": "browser",
                "conclusion": "failure",
                "started_at": iso(NOW - timedelta(days=1)),
                "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=30)),
                "steps": [{"name": "Run browser", "conclusion": "failure"}],
            }
        ],
    )
    bench.github.jobs[(rid, 1)] = [
        {
            "id": 9401,
            "name": "browser",
            "conclusion": "success",
            "started_at": iso(NOW - timedelta(days=1)),
            "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=30)),
            "steps": [{"name": "Run browser", "conclusion": "success"}],
        }
    ]
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=7, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "shed-browser-daily")
    assert row["state"] == "holding"
    assert row["scheduled_failures"] == 0


# ── Review regression tests (Pass 3 & Pass 4) ────────────────────────────────


def test_reg_21_job_with_paths_refused_and_from_branch_path_draft_no_job(bench: Bench) -> None:
    """Finding #21 (BLOCKER): `job` + `paths` (direct or via `from_branch`) is refused because a
    path filter skips the whole workflow; `from_branch` path draft omits `target.job`."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=301,
        created=NOW - timedelta(days=2),
        files=["packages/beds/README.md"],
    )
    _ok(gate_outcome_collect(since_days=7))

    # 1. Direct `job` + `paths` is refused with a suggestion to drop `job`.
    err = _refused(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            job="browser",
            paths=["endpoints/shed/**", "packages/beds/**", "!packages/beds/**/*.md"],
        ),
        "INVALID_INPUT",
    )
    assert "job" in err.suggestion.lower()

    # 2. `from_branch` + `job` when `pull_request.paths` changed is also refused.
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.replace(
            "      - 'packages/beds/**'\n",
            "      - 'packages/beds/**'\n      - '!packages/beds/**/*.md'\n",
        ),
        encoding="utf-8",
    )
    br_err = _refused(
        gate_outcome_replay(workflow="shed.yml", days=7, job="browser", from_branch=True),
        "INVALID_INPUT",
    )
    assert "job" in br_err.suggestion.lower()

    # 3. `from_branch` without `job` drafts `trigger-narrowed` with NO `target.job`.
    out_rel = "scripts/policy/gate-decisions/shed-path-no-job.json"
    data = _ok(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True, decision_out=out_rel)
    )
    assert data["written"] == out_rel
    draft = json.loads((bench.checkout / out_rel).read_text(encoding="utf-8"))
    assert draft["kind"] == "trigger-narrowed"
    assert "job" not in draft["target"]


def test_reg_22_fold_prunes_paths_for_folded_heads(bench: Bench) -> None:
    """Finding #22: `fold_record` prunes `paths` lines whose head has no unfolded run left while
    keeping `paths` lines for recent unfolded heads."""
    base = _seed_workflows(bench)
    old_time = NOW - timedelta(days=200)
    recent_time = NOW - timedelta(days=2)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=310,
        created=old_time,
        files=["endpoints/shed/src/old.ts"],
    )
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=311,
        created=recent_time,
        files=["endpoints/shed/src/new.ts"],
    )
    collected = _ok(gate_outcome_collect(since_days=210))
    old_day = old_time.date().isoformat()
    ranges = (collected.get("folded") or {}).get("folded", [])
    assert any(r["first"] <= old_day <= r["last"] for r in ranges)

    lines, bad = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    assert bad == 0
    kept_paths = {ln["id"] for ln in lines if ln["kind"] == "paths"}
    assert f"paths:{base}:{sha(310)}" not in kept_paths
    assert f"paths:{base}:{sha(311)}" in kept_paths


def test_reg_23_from_branch_uses_merge_base_not_tip(bench: Bench) -> None:
    """Finding #23: `from_branch` diffs working tree against `git merge-base HEAD origin/main`,
    not the advanced `origin/main` tip."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=320,
        created=NOW - timedelta(days=2),
        files=["packages/beds/README.md"],
    )
    _ok(gate_outcome_collect(since_days=7))

    # Branch off current HEAD, then advance `origin/main` to a newer commit that edits shed.yml.
    branch_head = _git(bench.checkout, "rev-parse", "HEAD")
    _commit_at(
        bench,
        {
            ".github/workflows/shed.yml": SHED_YML.replace(
                "      - 'packages/beds/**'\n",
                "      - 'packages/beds/**'\n      - 'packages/extra/**'\n",
            )
        },
        "ci: main adds extra path",
        NOW - timedelta(days=1),
    )
    # Move HEAD back to `branch_head` while `refs/remotes/origin/main` stays on the newer tip!
    _git(bench.checkout, "reset", "--hard", branch_head)

    # Working tree matches merge-base (branch_head), so `from_branch` must report NO change
    # rather than attributing origin/main's edit to this branch.
    err = _refused(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True), "INVALID_INPUT"
    )
    assert "no trigger path or event change" in err.message.lower()


def test_reg_25_from_branch_without_job_suggests_changed_job_ids(bench: Bench) -> None:
    """Finding #25: `from_branch` without `job` names the job(s) whose `if:` changed and
    suggests passing `job`."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=330,
        created=NOW - timedelta(days=2),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.replace(
            "  browser:\n    runs-on: ubuntu-latest\n",
            "  browser:\n    runs-on: ubuntu-latest\n    if: github.event_name == 'schedule'\n",
        ),
        encoding="utf-8",
    )
    err = _refused(
        gate_outcome_replay(workflow="shed.yml", days=7, from_branch=True), "INVALID_INPUT"
    )
    assert "browser" in err.message
    assert "job" in err.suggestion.lower()


def test_reg_26_undecided_step_key_first_wins_and_workflow_rename(bench: Bench) -> None:
    """Finding #26: duplicate step keys keep the first step (matching Node), multiline `run`
    steps key on full `run`, and renaming a workflow is flagged as removing the old workflow."""
    from botcore.commands.gate_outcome.report_decisions import (
        _diff_workflow_narrowings,
        _parse_workflow_full,
    )

    # 1. Duplicate step name: first step had no `if:`, second had `if: schedule`. Changing the
    #    first step to `if: schedule` MUST be flagged (last-wins would have masked it!).
    wf_dup_before = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  j:\n    steps:\n"
        "      - name: Check\n        run: echo 1\n"
        "      - name: Check\n        if: github.event_name == 'schedule'\n        run: echo 2\n"
    )
    wf_dup_after = _parse_workflow_full(
        "name: W\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  j:\n    steps:\n"
        "      - name: Check\n        if: github.event_name == 'schedule'\n        run: echo 1\n"
        "      - name: Check\n        if: github.event_name == 'schedule'\n        run: echo 2\n"
    )
    assert wf_dup_before is not None and wf_dup_after is not None
    assert len(_diff_workflow_narrowings(wf_dup_before, wf_dup_after)) >= 1

    # 2. Workflow rename via `git mv` triggers undecided `removed workflow` on old name.
    _seed_workflows(bench)
    _git(bench.checkout, "mv", ".github/workflows/beds.yml", ".github/workflows/beds-renamed.yml")
    _git(
        bench.checkout,
        "commit",
        "-q",
        "-m",
        "ci: rename beds workflow",
        when=NOW - timedelta(days=3),
    )
    _git(bench.checkout, "update-ref", "refs/remotes/origin/main", "HEAD")
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=335,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    rep = _ok(gate_outcome_report(days=30, by="decision"))
    assert any(
        u["workflow"] == "beds.yml" and "removed workflow" in u["change"] for u in rep["undecided"]
    )


def test_reg_27_undecided_since_bound_and_skip_compare(bench: Bench) -> None:
    """Finding #27: `find_undecided` passes `--since` to `git log`, and `--compare` does not
    re-run `find_undecided` for the comparison window."""
    from botcore.commands.gate_outcome import report_decisions as rd

    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=336,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    calls: list[tuple[str, ...]] = []
    orig_git_out = rd.git_out

    def spy_git_out(root: Path, *args: str, **kwargs: object) -> str:
        calls.append(args)
        return orig_git_out(root, *args, **kwargs)

    bench.monkeypatch.setattr(rd, "git_out", spy_git_out)
    _ok(gate_outcome_report(days=7, by="decision", compare_ending_days_ago=7))
    log_calls = [c for c in calls if c and c[0] == "log"]
    assert len(log_calls) == 1
    assert any(arg.startswith("--since=") for arg in log_calls[0])


def test_reg_28_paths_left_skips_push_events(bench: Bench) -> None:
    """Finding #28: `paths_left` skips `push` runs and does not call `/compare/` for them."""
    _seed_workflows(bench)
    rid = _add_ci(
        bench,
        workflow="shed.yml",
        event="push",
        head_num=340,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    bench.github.runs[rid]["pull_requests"] = [
        {"number": 7, "base": {"sha": sha(42)}, "head": {"sha": sha(340)}}
    ]
    _ok(gate_outcome_collect(since_days=7))
    assert not any("/compare/" in c for c in bench.github.calls)


def test_reg_29_folded_events_replay_includes_folded_pairs(bench: Bench) -> None:
    """Finding #29 (BLOCKER): workflow-level `events`-only replay over folded days includes
    delayed failure `pair` lines from those folded days and folded `also_failed_elsewhere`."""
    from botcore.commands.gate_outcome import fold as fold_mod
    from botcore.commands.gate_outcome.pairs_schema import pair_id

    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=350,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    old_day = (NOW.date() - timedelta(days=200)).isoformat()
    failed_at = f"{old_day}T10:00:00Z"
    at_s = iso(NOW)
    fail_head = sha(355)
    base_checks = {"ran": 4, "read": 4, "jobs_seen": [], "jobs_skipped": [], "summaries": {}}
    extra_lines = [
        {
            "id": fold_mod.workflow_id(old_day, ".github/workflows/shed.yml", "pull_request"),
            "kind": "folded-workflow",
            "v": record.RULES,
            "at": at_s,
            "day": old_day,
            "workflow": ".github/workflows/shed.yml",
            "event": "pull_request",
            "name": "Shed",
            "named_at": at_s,
            "counts": {
                "passed": 3,
                "failed": 1,
                "cancelled": 0,
                "action_required": 0,
                "skipped": 0,
                "other": 0,
            },
            "wall": 2400.0,
            "heads": [fail_head],
            "failed_heads": [fail_head],
            "going": [],
            "left_out": 0,
            "ran": 4,
            "with_steps": 4,
            "unreadable_steps": 0,
            "checks": base_checks,
            "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        },
        {
            "id": fold_mod.workflow_id(old_day, ".github/workflows/beds.yml", "pull_request"),
            "kind": "folded-workflow",
            "v": record.RULES,
            "at": at_s,
            "day": old_day,
            "workflow": ".github/workflows/beds.yml",
            "event": "pull_request",
            "name": "Beds",
            "named_at": at_s,
            "counts": {
                "passed": 3,
                "failed": 1,
                "cancelled": 0,
                "action_required": 0,
                "skipped": 0,
                "other": 0,
            },
            "wall": 1200.0,
            "heads": [fail_head],
            "failed_heads": [fail_head],
            "going": [],
            "left_out": 0,
            "ran": 4,
            "with_steps": 4,
            "unreadable_steps": 0,
            "checks": base_checks,
            "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        },
        {
            "id": pair_id("ci", "shed.yml / desktop / pnpm test:desktop", "pull_request", "9999:1"),
            "kind": "pair",
            "v": 1,
            "at": at_s,
            "source": "ci",
            "check": "shed.yml / desktop / pnpm test:desktop",
            "workflow": "shed.yml",
            "where": "pull_request",
            "pr": 88,
            "failed_run": 9999,
            "failed_attempt": 1,
            "failed_at": failed_at,
            "attempts": 1,
            "failed_head": fail_head,
            "failed_tree": None,
            "passed_run": 10000,
            "passed_attempt": 1,
            "passed_at": f"{old_day}T11:00:00Z",
            "passed_head": sha(356),
            "passed_tree": None,
            "label": "confirmed-catch",
            "facts": {
                "source": 1,
                "tests": 0,
                "new_tests": 0,
                "dependencies": 0,
                "other": 0,
                "base": "same",
                "context": "same",
            },
            "tests_failed": ["digest:0123456789abcdef"],
            "tests_passed_later": True,
            "test_changes": [],
            "changed_files": ["endpoints/shed/src/a.ts"],
            "diff_status": "read",
        },
    ]
    rec_path = bench.folder() / record.RECORD_FILE
    with rec_path.open("a", encoding="utf-8") as fh:
        for ln in extra_lines:
            fh.write(json.dumps(ln) + "\n")

    data = _ok(gate_outcome_replay(workflow="shed.yml", days=220, events=["schedule"]))
    assert data["not_replayed"] == 0
    assert data["failures"] == [
        {"label": "confirmed-catch", "count": 1, "also_failed_elsewhere": 1}
    ]


def test_reg_30_moved_or_retired_uses_pre_decision_path_filters(bench: Bench) -> None:
    """Finding #30 (BLOCKER): `_enrich_moved_or_retired` uses pre-decision path filters for a
    retired/whole-workflow move, and does NOT drop missing paths for an unfiltered workflow."""
    unfiltered_wf = (
        "name: Unfiltered\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  gate:\n    steps:\n      - run: echo ok\n"
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/unfiltered.yml": unfiltered_wf},
        "ci: add unfiltered workflow",
        NOW - timedelta(days=20),
    )

    dec_day = (NOW - timedelta(days=10)).date().isoformat()
    retired_dec = _seal(
        {
            "format": 2,
            "id": "shed-retired",
            "kind": "retired",
            "date": dec_day,
            "target": {"workflow": "shed.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 60,
                "runs_considered": 100,
                "runs_skipped": 100,
                "minutes": 500,
                "failures": 0,
                "not_replayed": 0,
                "events": ["schedule"],
            },
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Retired"],
            "expected": "Save CI",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    unfilt_dec = _seal(
        {
            "format": 2,
            "id": "unfiltered-gate-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "unfiltered.yml", "job": "gate"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 60,
                "runs_considered": 50,
                "runs_skipped": 50,
                "minutes": 100,
                "failures": 0,
                "not_replayed": 0,
                "events": ["schedule"],
            },
            "files": [".github/workflows/unfiltered.yml"],
            "evidence": ["Moved"],
            "expected": "Run daily",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    # Delete shed.yml when retiring it!
    (bench.checkout / ".github/workflows/shed.yml").unlink()
    _commit_at(
        bench,
        {
            "scripts/policy/gate-decisions/shed-retired.json": retired_dec,
            "scripts/policy/gate-decisions/unfiltered-gate-daily.json": unfilt_dec,
        },
        "ci: retire shed and move unfiltered gate",
        NOW - timedelta(days=10),
    )

    # PR 1: unrelated file (README.md) -> retired shed.yml must NOT count it; unfiltered DOES!
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=360,
        created=NOW - timedelta(days=3),
        files=["README.md"],
    )
    # PR 2: missing compare (404/gone) -> retired shed.yml must NOT count it; unfiltered DOES!
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=361,
        created=NOW - timedelta(days=2),
        files=None,
    )
    # PR 3: touches endpoints/shed/ -> BOTH retired shed.yml (1) and unfiltered (3) count it!
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=362,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=14))
    rep = _ok(gate_outcome_report(days=14, by="decision"))
    shed_row = next(r for r in rep["rows"] if r["decision"] == "shed-retired")
    unfilt_row = next(r for r in rep["rows"] if r["decision"] == "unfiltered-gate-daily")
    assert shed_row["since"]["runs_skipped"] == 1
    assert unfilt_row["since"]["runs_skipped"] == 3


def test_reg_31_trigger_narrowed_non_path_or_job_omits_since(bench: Bench) -> None:
    """Finding #31 (BLOCKER): `trigger-narrowed` on an unfiltered workflow or job-level target
    omits `since` instead of fabricating path-skipped counts."""
    unfilt = (
        "name: Unfilt\non:\n  pull_request:\n  push:\n"
        "jobs:\n  test:\n    steps:\n      - run: echo ok\n"
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/unfilt.yml": unfilt},
        "ci: add unfilt",
        NOW - timedelta(days=20),
    )
    dec_day = (NOW - timedelta(days=10)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "unfilt-drop-push",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "unfilt.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 60,
                "runs_considered": 20,
                "runs_skipped": 10,
                "minutes": 50,
                "failures": 0,
                "not_replayed": 0,
                "events": ["pull_request"],
            },
            "files": [".github/workflows/unfilt.yml"],
            "evidence": ["Drop push"],
            "expected": "Only run on PR",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/unfilt.yml": unfilt.replace("  push:\n", ""),
            "scripts/policy/gate-decisions/unfilt-drop-push.json": dec,
        },
        "ci: drop push from unfilt",
        NOW - timedelta(days=10),
    )
    _add_ci(
        bench,
        workflow="beds.yml",
        event="pull_request",
        head_num=370,
        created=NOW - timedelta(days=2),
        files=["packages/beds/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=14))
    rep = _ok(gate_outcome_report(days=14, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "unfilt-drop-push")
    assert "since" not in row


def test_reg_32_contradiction_catches_failed_attempt_before_cancelled_latest(bench: Bench) -> None:
    """Finding #32: a scheduled run whose attempt 1 failed and attempt 2 was cancelled (never
    passing) is still marked `contradicted`."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-browser-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "job": "browser"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Quiet"],
            "expected": "No scheduled failures",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/shed-browser-daily.json": dec},
        "chore: add moved-to-daily",
        NOW - timedelta(days=5),
    )
    rid = _add_ci(
        bench,
        workflow="shed.yml",
        event="schedule",
        head_num=380,
        created=NOW - timedelta(days=1),
        conclusion="cancelled",
        earlier=("failure",),
        jobs=[
            {
                "id": 9502,
                "name": "browser",
                "conclusion": "cancelled",
                "started_at": iso(NOW - timedelta(days=1)),
                "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=10)),
                "steps": [{"name": "Run browser", "conclusion": "cancelled"}],
            }
        ],
    )
    bench.github.jobs[(rid, 1)] = [
        {
            "id": 9501,
            "name": "browser",
            "conclusion": "failure",
            "started_at": iso(NOW - timedelta(days=1)),
            "completed_at": iso(NOW - timedelta(days=1) + timedelta(seconds=30)),
            "steps": [{"name": "Run browser", "conclusion": "failure"}],
        }
    ]
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=7, by="decision"))
    row = next(r for r in rep["rows"] if r["decision"] == "shed-browser-daily")
    assert row["state"] == "contradicted"
    assert row["scheduled_failures"] == 1
    assert row["contradicted_by"]["attempt"] == 1


def test_reg_33_undecided_matrix_job_and_run_step_matching(bench: Bench) -> None:
    """Finding #33: `_covered_by_decision` matches matrix job legs and `Run <cmd>` step targets."""
    matrix_before = (
        "name: Matrix\non:\n  pull_request:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  test:\n    name: Test (${{ matrix.py }})\n"
        "    steps:\n      - run: pnpm test:matrix\n"
    )
    matrix_after = matrix_before.replace(
        "      - run: pnpm test:matrix\n",
        "      - if: github.event_name == 'schedule'\n        run: pnpm test:matrix\n",
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/matrix.yml": matrix_before},
        "ci: add matrix",
        NOW - timedelta(days=15),
    )
    dec_day = (NOW - timedelta(days=4)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "matrix-step-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {
                "workflow": "matrix.yml",
                "job": "Test (3.12)",
                "check": "Run pnpm test:matrix",
            },
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/matrix.yml"],
            "evidence": ["Matrix leg"],
            "expected": "Run daily",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/matrix.yml": matrix_after,
            "scripts/policy/gate-decisions/matrix-step-daily.json": dec,
        },
        "ci: move matrix step with Run prefix and matrix leg",
        NOW - timedelta(days=4),
    )
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    assert not any(u["workflow"] == "matrix.yml" for u in rep["undecided"])


def test_reg_34_workflow_expr_word_boundaries() -> None:
    """Finding #34: `EV_NAME_ACCESS` / `SCHED_ACCESS` require word boundaries so unrelated
    identifiers like `inputs.github.event_name_override` remain opaque."""
    from botcore.commands.gate_outcome.workflow_expr import (
        EVENT_REF,
        allowed_events_for_expr,
        parse_event_expr,
    )

    expr = "inputs.github.event_name_override == 'x'"
    assert EVENT_REF.search(expr) is None
    assert parse_event_expr(expr) is not None
    assert allowed_events_for_expr(expr, ["pull_request", "schedule"]) == [
        "pull_request",
        "schedule",
    ]


def test_reg_35_decision_out_rejects_symlink_dir_component(bench: Bench) -> None:
    """Finding #35: `_write_decision_draft` rejects a symlink component along
    `scripts/policy/gate-decisions`."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=390,
        created=NOW - timedelta(days=1),
        files=["packages/beds/README.md"],
    )
    _ok(gate_outcome_collect(since_days=7))
    real_target = bench.checkout / "elsewhere"
    real_target.mkdir(parents=True, exist_ok=True)
    policy_dir = bench.checkout / "scripts/policy"
    policy_dir.mkdir(parents=True, exist_ok=True)
    (policy_dir / "gate-decisions").symlink_to(real_target)
    err = _refused(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            paths=["endpoints/shed/**"],
            decision_out="scripts/policy/gate-decisions/shed-sym.json",
        ),
        "INVALID_INPUT",
    )
    assert "symbolic link" in err.message.lower()


def test_reg_36_matrix_leg_isolation_and_yaml_id(bench: Bench) -> None:
    """Finding #36 (BLOCKER): a concrete matrix leg (`TypeScript (Node 24.x)`) isolates replay and
    decision contradiction from sibling legs (`TypeScript (Node 26.x)`) while still resolving
    `yaml_id` for `from_branch`."""
    matrix_yml = (
        "name: Matrix\n"
        "on:\n"
        "  pull_request:\n"
        "  schedule:\n"
        "    - cron: '0 6 * * *'\n"
        "jobs:\n"
        "  ts:\n"
        "    name: TypeScript (${{ matrix.node }})\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - name: Run unit tests\n"
        "        run: pnpm test\n"
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/matrix.yml": matrix_yml},
        "ci: add matrix workflow",
        NOW - timedelta(days=20),
    )
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "matrix-node24-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "matrix.yml", "job": "TypeScript (Node 24.x)"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/matrix.yml"],
            "evidence": ["Node 24 leg"],
            "expected": "Run daily",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/matrix-node24-daily.json": dec},
        "chore: node 24 decision",
        NOW - timedelta(days=5),
    )
    t_pr = NOW - timedelta(days=2)
    _add_ci(
        bench,
        workflow="matrix.yml",
        event="pull_request",
        head_num=401,
        created=t_pr,
        conclusion="failure",
        files=["packages/core/src/a.ts"],
        jobs=[
            {
                "id": 9601,
                "name": "TypeScript (Node 24.x)",
                "conclusion": "success",
                "started_at": iso(t_pr),
                "completed_at": iso(t_pr + timedelta(seconds=60)),
                "steps": [{"name": "Run unit tests", "conclusion": "success"}],
            },
            {
                "id": 9602,
                "name": "TypeScript (Node 26.x)",
                "conclusion": "failure",
                "started_at": iso(t_pr),
                "completed_at": iso(t_pr + timedelta(seconds=180)),
                "steps": [{"name": "Run unit tests", "conclusion": "failure"}],
            },
        ],
    )
    t_sched = NOW - timedelta(days=1)
    _add_ci(
        bench,
        workflow="matrix.yml",
        event="schedule",
        head_num=402,
        created=t_sched,
        conclusion="failure",
        jobs=[
            {
                "id": 9603,
                "name": "TypeScript (Node 24.x)",
                "conclusion": "success",
                "started_at": iso(t_sched),
                "completed_at": iso(t_sched + timedelta(seconds=60)),
                "steps": [{"name": "Run unit tests", "conclusion": "success"}],
            },
            {
                "id": 9604,
                "name": "TypeScript (Node 26.x)",
                "conclusion": "failure",
                "started_at": iso(t_sched),
                "completed_at": iso(t_sched + timedelta(seconds=180)),
                "steps": [{"name": "Run unit tests", "conclusion": "failure"}],
            },
        ],
    )
    _ok(gate_outcome_collect(since_days=7))

    # Replay targeting Node 24.x counts ONLY Node 24.x's 60s and zero failures.
    rep = _ok(
        gate_outcome_replay(
            workflow="matrix.yml",
            job="TypeScript (Node 24.x)",
            events=["schedule"],
            days=7,
        )
    )
    assert rep["runs_skipped"] == 1
    assert rep["minutes"] == 1
    assert rep["failures"] == []

    # `from_branch` resolves `yaml_id = "ts"` for the concrete matrix leg.
    (bench.checkout / ".github/workflows/matrix.yml").write_text(
        matrix_yml.replace(
            "    runs-on: ubuntu-latest\n",
            "    if: github.event_name == 'schedule'\n    runs-on: ubuntu-latest\n",
        ),
        encoding="utf-8",
    )
    br = _ok(
        gate_outcome_replay(
            workflow="matrix.yml",
            job="TypeScript (Node 24.x)",
            from_branch=True,
            days=7,
        )
    )
    assert br["runs_skipped"] == 1
    assert br["minutes"] == 1
    assert br["failures"] == []

    # Standing decision for Node 24.x is NOT contradicted by Node 26.x failing on schedule.
    dec_rep = _ok(gate_outcome_report(days=30, by="decision"))
    row = next(d for d in dec_rep["rows"] if d["decision"] == "matrix-node24-daily")
    assert row["scheduled_failures"] == 0
    assert row["state"] != "contradicted"


def test_reg_37_decision_out_merge_group_is_trigger_narrowed(bench: Bench) -> None:
    """Finding #37: `decision_out` uses `trigger-narrowed` (not `moved-to-daily`) when
    `merge_group` remains in `events`."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=405,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    out_rel = "scripts/policy/gate-decisions/shed-mg-only.json"
    _ok(
        gate_outcome_replay(
            workflow="shed.yml",
            days=7,
            events=["merge_group", "schedule"],
            decision_out=out_rel,
        )
    )
    saved = json.loads((bench.checkout / out_rel).read_text(encoding="utf-8"))
    assert saved["kind"] == "trigger-narrowed"


def test_reg_38_trigger_narrowed_honors_prior_paths_ignore(bench: Bench) -> None:
    """Finding #38: `_enrich_trigger_narrowed` honors a prior `paths-ignore` filter so already
    ignored heads are not counted as skipped by a migration to `paths`."""
    docs_before = (
        "name: Docs\n"
        "on:\n"
        "  pull_request:\n"
        "    paths-ignore:\n"
        "      - 'docs/**'\n"
        "  merge_group:\n"
        "jobs:\n"
        "  check:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: pnpm test:docs\n"
    )
    docs_after = (
        "name: Docs\n"
        "on:\n"
        "  pull_request:\n"
        "    paths:\n"
        "      - 'packages/app/**'\n"
        "  merge_group:\n"
        "jobs:\n"
        "  check:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: pnpm test:docs\n"
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/docs.yml": docs_before},
        "ci: add docs with paths-ignore",
        NOW - timedelta(days=20),
    )
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "docs-paths-migration",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "docs.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": {
                "days": 30,
                "paths": ["packages/app/**"],
                "runs_considered": 2,
                "runs_skipped": 1,
                "minutes": 5,
            },
            "files": [".github/workflows/docs.yml"],
            "evidence": ["Migrate to paths"],
            "expected": "Only run for packages/app",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/docs.yml": docs_after,
            "scripts/policy/gate-decisions/docs-paths-migration.json": dec,
        },
        "ci: migrate docs to paths",
        NOW - timedelta(days=5),
    )
    # Head 411 touches only docs/** (was already ignored by prior paths-ignore -> not skipped)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=411,
        created=NOW - timedelta(days=2),
        files=["docs/guide.md"],
    )
    # Head 412 touches scripts/tool.mjs (would have run under prior paths-ignore -> skipped)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=412,
        created=NOW - timedelta(days=1),
        files=["scripts/tool.mjs"],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    row = next(d for d in rep["rows"] if d["decision"] == "docs-paths-migration")
    assert row["since"]["runs_skipped"] == 1


def test_reg_39_by_decision_check_filter_matches_workflow_and_job_targets(bench: Bench) -> None:
    """Finding #39: `--by decision --check '<wf> / <job> / <step>'` includes workflow-level and
    job-level decisions for that workflow/job."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    wf_dec = _seal(
        {
            "format": 2,
            "id": "shed-wf-narrow",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "shed.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["wf level"],
            "expected": "wf scoped",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    job_dec = _seal(
        {
            "format": 2,
            "id": "shed-browser-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "job": "browser"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["job level"],
            "expected": "job daily",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    other_dec = _seal(
        {
            "format": 2,
            "id": "beds-wf-narrow",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "beds.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/beds.yml"],
            "evidence": ["other"],
            "expected": "other",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            "scripts/policy/gate-decisions/shed-wf-narrow.json": wf_dec,
            "scripts/policy/gate-decisions/shed-browser-daily.json": job_dec,
            "scripts/policy/gate-decisions/beds-wf-narrow.json": other_dec,
        },
        "chore: add workflow and job decisions",
        NOW - timedelta(days=5),
    )
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=420,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(
        gate_outcome_report(
            days=30,
            by="decision",
            check="shed.yml / browser / pnpm test:browser",
        )
    )
    ids = {d["decision"] for d in rep["rows"]}
    assert ids == {"shed-wf-narrow", "shed-browser-daily"}


def test_reg_40_check_target_aggregates_across_jobs(bench: Bench) -> None:
    """Finding #40: when `target.check` is a short step name without `target.job`,
    `_target_outcome_in_run` aggregates across all matching jobs so a failure in a later job
    contradicts the decision."""
    _seed_workflows(bench)
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-shared-step-daily",
            "kind": "moved-to-daily",
            "date": dec_day,
            "target": {"workflow": "shed.yml", "check": "Shared step"},
            "schedule": "0 6 * * *",
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Short step name across jobs"],
            "expected": "Zero schedule failures",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/shed-shared-step-daily.json": dec},
        "chore: check-only decision",
        NOW - timedelta(days=5),
    )
    t_sched = NOW - timedelta(days=1)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="schedule",
        head_num=425,
        created=t_sched,
        conclusion="failure",
        jobs=[
            {
                "id": 9701,
                "name": "browser",
                "conclusion": "success",
                "started_at": iso(t_sched),
                "completed_at": iso(t_sched + timedelta(seconds=30)),
                "steps": [{"name": "Shared step", "conclusion": "success"}],
            },
            {
                "id": 9702,
                "name": "desktop",
                "conclusion": "failure",
                "started_at": iso(t_sched),
                "completed_at": iso(t_sched + timedelta(seconds=30)),
                "steps": [{"name": "Shared step", "conclusion": "failure"}],
            },
        ],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    row = next(d for d in rep["rows"] if d["decision"] == "shed-shared-step-daily")
    assert row["scheduled_failures"] == 1
    assert row["state"] == "contradicted"


def test_reg_42_python_node_workflow_guard_parity() -> None:
    """Finding #42: Python (`checks.path_matches`, `workflow_expr.is_event_widening_or_same`) and
    Node (`scripts/gate-decisions-workflows.mjs`) agree on shared glob and `if:` fixtures,
    including non-segment `**/` like `foo**/bar`."""
    import shutil

    from botcore.commands.gate_outcome.checks import path_matches
    from botcore.commands.gate_outcome.workflow_expr import is_event_widening_or_same

    repo_root = Path(__file__).resolve().parents[3]
    wf_mjs = repo_root / "scripts/gate-decisions-workflows.mjs"
    assert wf_mjs.is_file()
    node = shutil.which("node")
    assert node is not None

    glob_cases = [
        ("foo**/bar", "foobar"),
        ("foo**/bar", "foo/bar"),
        ("foo**/bar", "foo123/x/bar"),
        ("**/bar", "bar"),
        ("**/bar", "a/b/bar"),
        ("packages/**/test.ts", "packages/test.ts"),
        ("packages/**/test.ts", "packages/a/b/test.ts"),
    ]
    expr_cases = [
        ("github.event_name == 'schedule'", None, ["pull_request", "schedule"]),
        (
            "github.event_name == 'schedule'",
            "github.event_name == 'schedule' || github.event_name == 'pull_request'",
            ["pull_request", "schedule"],
        ),
        (
            None,
            "github.event_name == 'schedule'",
            ["pull_request", "schedule"],
        ),
        (
            "github.event_name != 'pull_request'",
            "github.event_name == 'schedule'",
            ["pull_request", "merge_group", "schedule"],
        ),
    ]
    script = (
        f"import {{ patternSubsumes, isEventWideningOrSame }} from {json.dumps(wf_mjs.as_uri())};"
        "const payload = JSON.parse(process.argv[1]);"
        "const globs = payload.globs.map(([pat, path]) => patternSubsumes(pat, path));"
        "const exprs = payload.exprs.map(([b, a, ev]) => isEventWideningOrSame(b, a, ev));"
        "console.log(JSON.stringify({ globs, exprs }));"
    )
    done = subprocess.run(  # noqa: S603
        [
            node,
            "--input-type=module",
            "-e",
            script,
            json.dumps({"globs": glob_cases, "exprs": expr_cases}),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    node_out = json.loads(done.stdout)
    py_globs = [path_matches(path, [pat]) for pat, path in glob_cases]
    py_exprs = [is_event_widening_or_same(b, a, ev) for b, a, ev in expr_cases]
    assert py_globs == node_out["globs"]
    assert py_globs[0] is False  # `foo**/bar` must NOT match `foobar`
    assert py_exprs == node_out["exprs"]


def _archive_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "CI"}


def _archive_git(repo: Path, *args: str) -> str:
    done = subprocess.run(  # noqa: S603
        ["git", "-C", str(repo), "-c", "user.name=T", "-c", "user.email=t@example.invalid",
         "-c", "commit.gpgsign=false", *args],
        check=True, capture_output=True, text=True, env=_archive_env(),
    )  # fmt: skip
    return done.stdout.strip()


def _archive_workflow(pr: list[str], push: list[str]) -> str:
    def listed(paths: list[str]) -> str:
        return "".join(f"      - '{one}'\n" for one in paths)

    return (
        "name: Scenarios\non:\n"
        f"  pull_request:\n    paths:\n{listed(pr)}"
        f"  push:\n    branches: [main]\n    paths:\n{listed(push)}"
        "  merge_group:\n"
        "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo test\n"
    )


_ARCHIVE_FILES = ("happy.scenario.yaml", "refusal.scenario.yaml", "fixtures/bed.json")


def _archive_case(  # noqa: C901, PLR0912 - one fixture per refusal Node proves
    tmp: Path, name: str, feature: str, how: str
) -> dict[str, str]:
    """A synthetic repository whose last commit drops `feature`'s active scenarios glob.

    `how` picks the archive: `earlier` (an earlier base commit made the whole move), `same` (the
    move lands with the drop), or a refused variant: `partial`, `changed`, `narrowed`, `split`,
    `shallow`, `shallow-partial` (a deletion hidden behind the shallow boundary), `pr-only`,
    `unmodelled`, `ignored` (a `paths-ignore` list beside the new paths) or `missing-base`."""
    old = f"docs/features/active/{feature}/scenarios"
    new = f"docs/features/complete/{feature}/scenarios"
    repo = tmp / name
    repo.mkdir()
    _archive_git(repo, "init", "-q", "-b", "main")

    def write(rel: str, text: str) -> None:
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_text(text, encoding="utf-8")

    def move(names: tuple[str, ...]) -> None:
        for one in names:
            (repo / new / one).parent.mkdir(parents=True, exist_ok=True)
            _archive_git(repo, "mv", f"{old}/{one}", f"{new}/{one}")

    def commit(message: str) -> str:
        _archive_git(repo, "add", "-A")
        _archive_git(repo, "commit", "-q", "--allow-empty", "-m", message)
        return _archive_git(repo, "rev-parse", "HEAD")

    wf = ".github/workflows/scenarios.yml"
    write("src/a.txt", "a\n")
    for one in _ARCHIVE_FILES:
        write(f"{old}/{one}", f"{one}\n")
    before = _archive_workflow(["src/**", f"{old}/**"], ["src/**", f"{old}/**"])
    write(wf, before)
    commit("feat: live feature")
    if how in ("earlier", "shallow", "split", "shallow-partial"):
        if how == "split":
            move(_ARCHIVE_FILES[2:])
            commit("docs: move the fixture first")
            move(_ARCHIVE_FILES[:2])
        elif how == "shallow-partial":
            _archive_git(repo, "rm", "-q", f"{old}/{_ARCHIVE_FILES[2]}")
            commit("docs: drop the fixture")
            move(_ARCHIVE_FILES[:2])
        else:
            move(_ARCHIVE_FILES)
        before = _archive_workflow(
            ["src/**", f"{old}/**", f"{new}/**"], ["src/**", f"{old}/**", f"{new}/**"]
        )
        write(wf, before)
        commit("docs: archive to complete/")
    if how in ("shallow", "shallow-partial"):
        depth = "1" if how == "shallow" else "2"  # 2 keeps the move's parent, not the deletion's
        origin, repo = repo, tmp / f"{name}-shallow"
        subprocess.run(  # noqa: S603
            ["git", "clone", "-q", "--depth", depth, origin.as_uri(), str(repo)],  # noqa: S607
            check=True, env=_archive_env(),
        )  # fmt: skip
    base = _archive_git(repo, "rev-parse", "HEAD")
    pr = push = ["src/**", f"{new}/**"]
    if how in ("same", "changed", "narrowed", "pr-only", "unmodelled", "ignored", "missing-base"):
        move(_ARCHIVE_FILES)
    if how == "partial":
        move(_ARCHIVE_FILES[:2])
        _archive_git(repo, "rm", "-q", f"{old}/{_ARCHIVE_FILES[2]}")
    if how == "changed":
        write(f"{new}/{_ARCHIVE_FILES[0]}", "edited on the way\n")
    if how == "narrowed":
        push = ["src/**", f"{new}/*.yaml"]  # leaves fixtures/bed.json uncovered
    if how == "pr-only":
        push = ["src/**", f"{old}/**", f"{new}/**"]
    if how == "unmodelled":
        pr = ["src/**", f"{new}/**", "docs/?.md"]
    if how == "missing-base":
        base = "0" * 40
    after = _archive_workflow(pr, push)
    if how == "ignored":
        after = after.replace(
            "  merge_group:\n", "    paths-ignore:\n      - 'docs/**/*.md'\n  merge_group:\n"
        )
    write(wf, after)
    head = commit("ci: drop the archived filter")
    return {
        "dir": str(repo),
        "base": base,
        "head": head,
        "pattern": f"{old}/**",
        "before": before,
        "after": after,
    }


def test_reg_42b_python_node_archive_move_parity(tmp_path: Path) -> None:
    """#5423: the report's archive-move proof agrees with Node's `proveArchivedScenarioMove`
    (#4961) on the outside-trust and test-effectiveness moves on `pull_request` and `push`, and
    `_diff_workflow_narrowings` drops a removal only when the move is proved. Missing history, a
    partial or split move, a content change and narrowed coverage stay undecided."""
    import shutil

    from botcore.commands.gate_outcome.archive_moves import (
        archived_move_proofs,
        prove_archived_scenario_move,
    )
    from botcore.commands.gate_outcome.report_decisions import (
        _diff_workflow_narrowings,
        _parse_workflow_full,
    )

    repo_root = Path(__file__).resolve().parents[3]
    base_mjs = repo_root / "scripts/gate-decisions-base.mjs"
    wf_mjs = repo_root / "scripts/gate-decisions-workflows.mjs"
    node = shutil.which("node")
    assert node is not None
    expected = {
        "outside-trust-earlier": ("outside-trust", "earlier", None),
        "test-effectiveness-same": ("test-effectiveness", "same", None),
        "partial": ("test-effectiveness", "partial", "an earlier commit removed|no destination"),
        "changed": ("test-effectiveness", "changed", "changed mode or content"),
        "narrowed": ("outside-trust", "narrowed", "push.paths does not cover .*fixtures/bed.json"),
        "split": ("outside-trust", "split", "an earlier commit removed files from"),
        "shallow": ("outside-trust", "shallow", "no commit on the base touched"),
        "pr-only": ("outside-trust", "pr-only", "push still lists it"),
        "unmodelled": ("outside-trust", "unmodelled", "syntax this proof does not model: docs/"),
        "ignored": ("outside-trust", "ignored", "push also has paths-ignore"),
        "missing-base": ("outside-trust", "missing-base", r"^git could not read the move \("),
        "shallow-partial": ("outside-trust", "shallow-partial", "the history is shallow"),
    }
    cases = {
        name: _archive_case(tmp_path, name, feature, how)
        for name, (feature, how, _reason) in expected.items()
    }
    script = (
        "import { execFileSync } from 'node:child_process';"
        f"import {{ proveArchivedScenarioMove }} from {json.dumps(base_mjs.as_uri())};"
        f"import {{ parseWorkflow }} from {json.dumps(wf_mjs.as_uri())};"
        "const cases = JSON.parse(process.argv[1]);"
        "const out = {};"
        "for (const [name, c] of Object.entries(cases)) {"
        "  const git = (args) => execFileSync('git', args,"
        "    { cwd: c.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });"
        "  const r = proveArchivedScenarioMove({ git, base: c.base, head: c.head,"
        "    pattern: c.pattern, before: parseWorkflow(c.before), after: parseWorkflow(c.after) });"
        "  out[name] = { proved: r.proved, reason: r.reason ?? '' };"
        "}"
        "console.log(JSON.stringify(out));"
    )
    done = subprocess.run(  # noqa: S603
        [node, "--input-type=module", "-e", script, json.dumps(cases)],
        capture_output=True, text=True, check=True, env=_archive_env(),
    )  # fmt: skip
    node_out = json.loads(done.stdout)

    for name, (_feature, _how, reason) in expected.items():
        case = cases[name]
        repo, pattern = Path(case["dir"]), case["pattern"]
        before = _parse_workflow_full(case["before"])
        after = _parse_workflow_full(case["after"])
        assert before is not None and after is not None
        py = prove_archived_scenario_move(
            repo, base=case["base"], head=case["head"], pattern=pattern, before=before, after=after
        )
        # The report reads landed commits and has no index, so only Node names it.
        node_reason = node_out[name]["reason"].replace(" and in the index", "")
        if name == "missing-base":  # git's own message differs between the two readers
            assert not node_out[name]["proved"]
            assert node_reason.startswith("git could not read the move ("), node_reason
        else:
            assert (py.proved, py.reason) == (node_out[name]["proved"], node_reason), name
        if reason is None:
            assert py.proved, f"{name}: {py.reason}"
            assert len(py.moves) == len(_ARCHIVE_FILES)
        else:
            assert not py.proved
            assert re.search(reason, py.reason), f"{name}: {py.reason}"

        proofs = archived_move_proofs(
            repo, base=case["base"], head=case["head"], before=before, after=after
        )
        changes = [found[0] for found in _diff_workflow_narrowings(before, after, proofs)]
        removals = {
            event: [
                one
                for one in changes
                if one.startswith(f'narrowed {event}.paths by removing "{pattern}"')
            ]
            for event in ("pull_request", "push")
        }
        if py.proved:
            assert changes == [], f"{name}: {changes}"
        else:
            # Each event that dropped the glob still asks for a decision, and says why.
            dropped = [
                ev
                for ev in ("pull_request", "push")
                if pattern not in (after.filters[ev].paths or [])
            ]
            assert dropped, name
            for event in dropped:
                assert len(removals[event]) == 1, f"{name} {event}: {changes}"
                assert f"(archive move not proved: {py.reason})" in removals[event][0]


def test_reg_42c_undecided_skips_proved_archive_moves(bench: Bench) -> None:
    """#5423: `find_undecided` leaves out a dropped archived scenarios glob once git proves the
    move, as Node's workflow guard does, and still reports an unproved one with its reason."""
    _seed_workflows(bench)

    def feature_files(feature: str) -> dict[str, str]:
        old = f"docs/features/active/{feature}/scenarios"
        return {f"{old}/{one}": f"{feature} {one}\n" for one in _ARCHIVE_FILES}

    def both(*paths: str) -> str:
        return _archive_workflow(list(paths), list(paths))

    def old_new(feature: str) -> tuple[str, str]:
        return (
            f"docs/features/active/{feature}/scenarios",
            f"docs/features/complete/{feature}/scenarios",
        )

    def move(feature: str) -> None:
        old, new = old_new(feature)
        for one in _ARCHIVE_FILES:
            (bench.checkout / new / one).parent.mkdir(parents=True, exist_ok=True)
            _git(bench.checkout, "mv", f"{old}/{one}", f"{new}/{one}")

    ot_old, ot_new = old_new("outside-trust")
    te_old, te_new = old_new("test-effectiveness")
    ch_old, ch_new = old_new("changed-bench")
    _commit_at(
        bench,
        {
            **feature_files("outside-trust"),
            **feature_files("test-effectiveness"),
            **feature_files("changed-bench"),
            ".github/workflows/factory.yml": both("src/**", f"{ot_old}/**"),
            ".github/workflows/botcore.yml": both("src/**", f"{te_old}/**"),
            ".github/workflows/changed.yml": both("src/**", f"{ch_old}/**"),
        },
        "feat: three live features",
        NOW - timedelta(days=6),
    )
    # outside-trust: archived by an earlier commit that kept the old glob beside the new one.
    move("outside-trust")
    _commit_at(
        bench,
        {".github/workflows/factory.yml": both("src/**", f"{ot_old}/**", f"{ot_new}/**")},
        "docs: archive outside-trust",
        NOW - timedelta(days=5),
    )
    _commit_at(
        bench,
        {".github/workflows/factory.yml": both("src/**", f"{ot_new}/**")},
        "ci: drop outside-trust's archived filter",
        NOW - timedelta(days=4),
    )
    # test-effectiveness: the move lands with the drop.
    move("test-effectiveness")
    _commit_at(
        bench,
        {".github/workflows/botcore.yml": both("src/**", f"{te_new}/**")},
        "docs: archive test-effectiveness and drop its filter",
        NOW - timedelta(days=3),
    )
    # changed-bench: a file changes on the way, so the move is not proved.
    move("changed-bench")
    _commit_at(
        bench,
        {
            f"{ch_new}/{_ARCHIVE_FILES[0]}": "edited on the way\n",
            ".github/workflows/changed.yml": both("src/**", f"{ch_new}/**"),
        },
        "docs: archive changed-bench, editing a scenario",
        NOW - timedelta(days=2),
    )
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=431,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    flagged = {(u["workflow"], u["change"]) for u in rep["undecided"]}
    assert not any(wf in ("factory.yml", "botcore.yml") for wf, _ in flagged), flagged
    changed = sorted(change for wf, change in flagged if wf == "changed.yml")
    assert len(changed) == 2, changed  # noqa: PLR2004 - pull_request and push
    for event, change in zip(("pull_request", "push"), changed, strict=True):
        assert change.startswith(f'narrowed {event}.paths by removing "{ch_old}/**"')
        assert "(archive move not proved: " in change
        assert "changed mode or content in the move" in change


def test_reg_43_find_undecided_single_git_log_no_diff_tree(bench: Bench) -> None:
    """Finding #43: `find_undecided` reads changed workflow and decision paths from a single
    `git log --name-status` call without spawning per-commit `git diff-tree` calls."""
    from botcore.commands.gate_outcome import report_decisions as rd

    _seed_workflows(bench)
    # Commit 1: covered narrowing (adds decision JSON in the same commit)
    dec_day = (NOW - timedelta(days=4)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "shed-covered-narrow",
            "kind": "trigger-narrowed",
            "date": dec_day,
            "target": {"workflow": "shed.yml"},
            "approved": {"by": "owner", "at": dec_day, "how": "direct"},
            "replay": None,
            "files": [".github/workflows/shed.yml"],
            "evidence": ["Covered"],
            "expected": "Narrowed",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {
            ".github/workflows/shed.yml": SHED_YML.replace(
                "      - 'packages/beds/**'\n",
                "",
            ),
            "scripts/policy/gate-decisions/shed-covered-narrow.json": dec,
        },
        "ci: covered narrow of shed",
        NOW - timedelta(days=4),
    )
    # Commit 2: undecided narrowing on beds.yml
    _commit_at(
        bench,
        {
            ".github/workflows/beds.yml": BEDS_YML.replace(
                "      - 'packages/beds/**'\n",
                "      - 'packages/beds/src/**'\n",
            ),
        },
        "ci: undecided narrow of beds",
        NOW - timedelta(days=2),
    )
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=430,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))

    calls: list[tuple[str, ...]] = []
    orig_git_out = rd.git_out

    def spy_git_out(root: Path, *args: str, **kwargs: object) -> str:
        calls.append(args)
        return orig_git_out(root, *args, **kwargs)

    bench.monkeypatch.setattr(rd, "git_out", spy_git_out)
    rep = _ok(gate_outcome_report(days=30, by="decision"))
    assert not any(c and c[0] == "diff-tree" for c in calls)
    assert any(u["workflow"] == "beds.yml" for u in rep["undecided"])
    assert not any(u["workflow"] == "shed.yml" for u in rep["undecided"])


def test_reg_45_from_branch_refuses_removed_job(bench: Bench) -> None:
    """Finding #45: `gate-outcome-replay --job <id> --from-branch` refuses when the target job
    was deleted or renamed on the branch instead of treating it as running on every event."""
    _seed_workflows(bench)
    _add_ci(
        bench,
        workflow="shed.yml",
        event="pull_request",
        head_num=450,
        created=NOW - timedelta(days=1),
        files=["endpoints/shed/src/a.ts"],
    )
    _ok(gate_outcome_collect(since_days=7))
    # Delete the `browser` job on the branch while leaving `desktop`.
    (bench.checkout / ".github/workflows/shed.yml").write_text(
        SHED_YML.split("  browser:\n")[0],
        encoding="utf-8",
    )
    err = _refused(
        gate_outcome_replay(workflow="shed.yml", job="browser", from_branch=True, days=7),
        "INVALID_INPUT",
    )
    assert "removed or renamed" in err.message


def test_reg_46_job_matcher_matches_reusable_callee_check_id() -> None:
    """Finding #46: `JobMatcher.matches_check_id` matches check IDs whose job name contains
    `' / '` (local reusable-workflow callee jobs `<caller> / <callee>`)."""
    from botcore.commands.gate_outcome.replay import JobMatcher

    matcher = JobMatcher(
        query="caller / callee",
        yaml_id=None,
        known_jobs=[],
        display_names={"caller / callee"},
    )
    assert matcher.matches_check_id("shed.yml", "shed.yml / caller / callee / Run tests")
    assert not matcher.matches_check_id("shed.yml", "shed.yml / caller / other / Run tests")


def test_reg_47_standing_decisions_includes_parent_job_for_matrix_leg(bench: Bench) -> None:
    """Finding #47: replaying a concrete matrix leg (`TypeScript (Node 24.x)`) still lists
    standing decisions targeting the parent YAML job (`ts`)."""
    matrix_yml = (
        "name: Matrix\n"
        "on:\n"
        "  pull_request:\n"
        "  schedule:\n"
        "    - cron: '0 6 * * *'\n"
        "jobs:\n"
        "  ts:\n"
        "    name: TypeScript (${{ matrix.node }})\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: pnpm test\n"
    )
    _seed_workflows(bench)
    _commit_at(
        bench,
        {".github/workflows/matrix.yml": matrix_yml},
        "ci: add matrix workflow",
        NOW - timedelta(days=20),
    )
    dec_day = (NOW - timedelta(days=5)).date().isoformat()
    dec = _seal(
        {
            "format": 2,
            "id": "matrix-ts-kept",
            "kind": "kept",
            "date": dec_day,
            "target": {"workflow": "matrix.yml", "job": "ts"},
            "replay": None,
            "files": [".github/workflows/matrix.yml"],
            "evidence": ["Parent job decision"],
            "expected": "Keep on PR",
            "look_again": (NOW + timedelta(days=60)).date().isoformat(),
            "replaces": None,
        }
    )
    _commit_at(
        bench,
        {"scripts/policy/gate-decisions/matrix-ts-kept.json": dec},
        "chore: parent job kept decision",
        NOW - timedelta(days=5),
    )
    t_pr = NOW - timedelta(days=1)
    _add_ci(
        bench,
        workflow="matrix.yml",
        event="pull_request",
        head_num=460,
        created=t_pr,
        files=["packages/core/src/a.ts"],
        jobs=[
            {
                "id": 9801,
                "name": "TypeScript (Node 24.x)",
                "conclusion": "success",
                "started_at": iso(t_pr),
                "completed_at": iso(t_pr + timedelta(seconds=60)),
                "steps": [{"name": "Run pnpm test", "conclusion": "success"}],
            },
        ],
    )
    _ok(gate_outcome_collect(since_days=7))
    rep = _ok(
        gate_outcome_replay(
            workflow="matrix.yml",
            job="TypeScript (Node 24.x)",
            events=["schedule"],
            days=7,
        )
    )
    assert any(d["decision"] == "matrix-ts-kept" for d in rep["decisions"])


def test_reg_48_target_outcome_matches_lefthook_group_step_prefix() -> None:
    """Finding #48: `_target_outcome_in_run` matches a 3-part Lefthook group step target
    (`<wf> / <job> / <step>`) against 4-part command entries (`<wf> / <job> / <step> / <cmd>`)."""
    from botcore.commands.gate_outcome.checks import Job, Known, Step
    from botcore.commands.gate_outcome.record import Record
    from botcore.commands.gate_outcome.report_decisions import _target_outcome_in_run

    known = Known(
        jobs=[
            Job(
                file="ci.yml",
                template="check",
                legs=["check"],
                steps=[
                    Step(
                        label="Quality gate",
                        shown="Quality gate",
                        group="ci",
                        commands=("lint", "typecheck"),
                    )
                ],
            )
        ]
    )
    rec = Record()
    rec.shapes["shape:s1"] = {
        "id": "shape:s1",
        "kind": "shape",
        "jobs": [["check", ["Quality gate"]]],
    }
    rec.steps["steps:700:1"] = {
        "id": "steps:700:1",
        "kind": "steps",
        "shape": "shape:s1",
        "seconds": [[10.0, [10.0]]],
        "conclusions": [["failure", ["failure"]]],
    }
    rec.groups["group:700:1"] = {
        "id": "group:700:1",
        "kind": "group",
        "steps": [
            [
                "check",
                "Quality gate",
                "read",
                "ci",
                [["lint", "passed", 3.0], ["typecheck", "failed", 7.0]],
            ]
        ],
    }
    run = {"run": 700, "attempt": 1, "conclusion": "failure"}
    outcome = _target_outcome_in_run(
        run,
        rec,
        known,
        "ci.yml",
        None,
        "ci.yml / check / Quality gate",
    )
    assert outcome == "failed"


def _init_plain_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "README.md").write_text("hi\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, check=True)


def test_gate_outcome_decision_tracker_respects_prior_trigger_events(tmp_path: Path) -> None:
    """#6033 (5): DecisionTracker skips merge_group runs for pull_request-only workflows."""
    from datetime import UTC

    from botcore.commands.gate_outcome import report_decisions
    from botcore.commands.gate_outcome.decisions import Decisions, Entry
    from botcore.commands.gate_outcome.record import Record

    repo = tmp_path / "repo"
    _init_plain_repo(repo)
    wf_dir = repo / ".github" / "workflows"
    wf_dir.mkdir(parents=True)
    (wf_dir / "docs.yml").write_text(
        "name: Docs\non:\n  pull_request:\njobs:\n  lint:\n    runs-on: ubuntu-latest\n"
        "    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add docs workflow"], cwd=repo, check=True)
    before_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    # Retire docs.yml in a second commit so `before_sha` is commit~1
    (wf_dir / "docs.yml").unlink()
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "retire docs workflow"], cwd=repo, check=True)
    tip_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    day_now = datetime.now(UTC)
    decided = (day_now - timedelta(days=2)).strftime("%Y-%m-%d")
    after = (day_now - timedelta(days=1)).strftime("%Y-%m-%dT12:00:00Z")

    entry = Entry(
        data={
            "id": "dec-docs",
            "format": 2,
            "kind": "retired",
            "date": decided,
            "target": {"workflow": "docs.yml"},
            "reason": "test",
        }
    )
    rec = Record(
        runs={
            "run:1:1": {
                "id": "run:1:1",
                "run": 1,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "pull_request",
                "head": before_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
            "run:2:1": {
                "id": "run:2:1",
                "run": 2,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "merge_group",
                "head": before_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
        }
    )
    decs = Decisions(ref="main", commit=tip_sha, entries=[entry])
    tracker = report_decisions.DecisionTracker(repo, rec, None, decs, day_now)
    row: dict = {"id": "dec-docs", "kind": "retired", "target": {"workflow": "docs.yml"}}
    tracker.enrich(entry, row)
    assert row["since"]["runs_skipped"] == 1, row["since"]


def test_gate_outcome_decision_tracker_respects_prior_events_for_narrowed_and_dispatch(
    tmp_path: Path,
) -> None:
    """#6033 (5): trigger-narrowed and workflow_dispatch-only retired respect prior events."""
    from datetime import UTC

    from botcore.commands.gate_outcome import report_decisions
    from botcore.commands.gate_outcome.decisions import Decisions, Entry
    from botcore.commands.gate_outcome.record import Record

    repo = tmp_path / "repo"
    _init_plain_repo(repo)
    wf_dir = repo / ".github" / "workflows"
    wf_dir.mkdir(parents=True)
    (wf_dir / "pr_only.yml").write_text(
        "name: PR Only\non:\n  pull_request:\n    paths:\n      - 'packages/**'\n"
        "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    (wf_dir / "manual.yml").write_text(
        "name: Manual\non:\n  workflow_dispatch:\n"
        "jobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add workflows"], cwd=repo, check=True)
    base_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    day_now = datetime.now(UTC)
    decided = (day_now - timedelta(days=2)).strftime("%Y-%m-%d")
    after = (day_now - timedelta(days=1)).strftime("%Y-%m-%dT12:00:00Z")

    # Narrow pr_only.yml and retire manual.yml alongside their decision files.
    dec_dir = repo / "scripts" / "policy" / "gate-decisions"
    dec_dir.mkdir(parents=True)
    (wf_dir / "pr_only.yml").write_text(
        "name: PR Only\non:\n  pull_request:\n    paths:\n      - 'packages/a/**'\n"
        "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    (wf_dir / "manual.yml").unlink()
    (dec_dir / "dec-pr-only.json").write_text("{}\n", encoding="utf-8")
    (dec_dir / "dec-manual.json").write_text("{}\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "narrow and retire"], cwd=repo, check=True)
    tip_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    head_sha = sha(501)
    narrow_entry = Entry(
        data={
            "id": "dec-pr-only",
            "format": 2,
            "kind": "trigger-narrowed",
            "date": decided,
            "target": {"workflow": "pr_only.yml"},
            "reason": "test",
        }
    )
    manual_entry = Entry(
        data={
            "id": "dec-manual",
            "format": 2,
            "kind": "retired",
            "date": decided,
            "target": {"workflow": "manual.yml"},
            "reason": "test",
        }
    )
    rec = Record(
        runs={
            "run:10:1": {
                "id": "run:10:1",
                "run": 10,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "pull_request",
                "base": base_sha,
                "head": head_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
            "run:11:1": {
                "id": "run:11:1",
                "run": 11,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "merge_group",
                "base": base_sha,
                "head": head_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "failure",
            },
        },
        paths={
            f"paths:{base_sha}:{head_sha}": {
                "id": f"paths:{base_sha}:{head_sha}",
                "status": "read",
                "files": ["packages/b/x.py"],
                "truncated": False,
            }
        },
    )
    decs = Decisions(ref="main", commit=tip_sha, entries=[narrow_entry, manual_entry])
    tracker = report_decisions.DecisionTracker(repo, rec, None, decs, day_now)

    narrow_row: dict = {
        "id": "dec-pr-only",
        "kind": "trigger-narrowed",
        "target": {"workflow": "pr_only.yml"},
    }
    tracker.enrich(narrow_entry, narrow_row)
    assert narrow_row["since"]["runs_skipped"] == 1, narrow_row["since"]
    assert narrow_row["failures_elsewhere"] == 0, narrow_row

    manual_row: dict = {
        "id": "dec-manual",
        "kind": "retired",
        "target": {"workflow": "manual.yml"},
    }
    tracker.enrich(manual_entry, manual_row)
    assert manual_row["since"]["runs_skipped"] == 0, manual_row["since"]


def test_gate_outcome_decision_tracker_retired_display_name_job(tmp_path: Path) -> None:
    """#6033 (5): a retired job targeted by display name uses its pre-retirement if: events."""
    from datetime import UTC

    from botcore.commands.gate_outcome import report_decisions
    from botcore.commands.gate_outcome.decisions import Decisions, Entry
    from botcore.commands.gate_outcome.record import Record

    repo = tmp_path / "repo"
    _init_plain_repo(repo)
    wf_dir = repo / ".github" / "workflows"
    wf_dir.mkdir(parents=True)
    (wf_dir / "mixed.yml").write_text(
        "name: Mixed\non:\n  pull_request:\n  merge_group:\n"
        "jobs:\n  pr_lint:\n    name: PR Lint\n    if: github.event_name == 'pull_request'\n"
        "    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add workflow"], cwd=repo, check=True)
    base_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    dec_dir = repo / "scripts" / "policy" / "gate-decisions"
    dec_dir.mkdir(parents=True)
    (wf_dir / "mixed.yml").unlink()
    (dec_dir / "dec-pr-lint.json").write_text("{}\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "retire job"], cwd=repo, check=True)
    tip_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    day_now = datetime.now(UTC)
    decided = (day_now - timedelta(days=2)).strftime("%Y-%m-%d")
    after = (day_now - timedelta(days=1)).strftime("%Y-%m-%dT12:00:00Z")

    job_entry = Entry(
        data={
            "id": "dec-pr-lint",
            "format": 2,
            "kind": "retired",
            "date": decided,
            "target": {"workflow": "mixed.yml", "job": "PR Lint"},
            "reason": "test",
        }
    )
    rec = Record(
        runs={
            "run:20:1": {
                "id": "run:20:1",
                "run": 20,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "pull_request",
                "head": base_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
            "run:21:1": {
                "id": "run:21:1",
                "run": 21,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "merge_group",
                "head": base_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
        }
    )
    decs = Decisions(ref="main", commit=tip_sha, entries=[job_entry])
    tracker = report_decisions.DecisionTracker(repo, rec, None, decs, day_now)
    job_row: dict = {
        "id": "dec-pr-lint",
        "kind": "retired",
        "target": {"workflow": "mixed.yml", "job": "PR Lint"},
    }
    tracker.enrich(job_entry, job_row)
    assert job_row["since"]["runs_skipped"] == 1, job_row["since"]


def test_gate_outcome_decision_tracker_late_moved_to_daily(tmp_path: Path) -> None:
    """#6033 (5): a late moved-to-daily decision on a schedule-only prior workflow keeps savings."""
    from datetime import UTC

    from botcore.commands.gate_outcome import report_decisions
    from botcore.commands.gate_outcome.decisions import Decisions, Entry
    from botcore.commands.gate_outcome.record import Record

    repo = tmp_path / "repo"
    _init_plain_repo(repo)
    wf_dir = repo / ".github" / "workflows"
    wf_dir.mkdir(parents=True)
    (wf_dir / "daily.yml").write_text(
        "name: Daily\non:\n  schedule:\n    - cron: '0 6 * * *'\n"
        "jobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add schedule workflow"], cwd=repo, check=True)
    base_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    dec_dir = repo / "scripts" / "policy" / "gate-decisions"
    dec_dir.mkdir(parents=True)
    (dec_dir / "dec-late-daily.json").write_text("{}\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "record late decision"], cwd=repo, check=True)
    tip_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    day_now = datetime.now(UTC)
    decided = (day_now - timedelta(days=2)).strftime("%Y-%m-%d")
    after = (day_now - timedelta(days=1)).strftime("%Y-%m-%dT12:00:00Z")

    daily_entry = Entry(
        data={
            "id": "dec-late-daily",
            "format": 2,
            "kind": "moved-to-daily",
            "date": decided,
            "target": {"workflow": "daily.yml"},
            "reason": "test",
        }
    )
    rec = Record(
        runs={
            "run:22:1": {
                "id": "run:22:1",
                "run": 22,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "pull_request",
                "head": base_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
            "run:23:1": {
                "id": "run:23:1",
                "run": 23,
                "attempt": 1,
                "workflow": ".github/workflows/ci.yml",
                "name": "CI",
                "event": "merge_group",
                "head": base_sha,
                "created": after,
                "started": after,
                "updated": after,
                "status": "completed",
                "conclusion": "success",
            },
        }
    )
    decs = Decisions(ref="main", commit=tip_sha, entries=[daily_entry])
    tracker = report_decisions.DecisionTracker(repo, rec, None, decs, day_now)
    daily_row: dict = {
        "id": "dec-late-daily",
        "kind": "moved-to-daily",
        "target": {"workflow": "daily.yml"},
    }
    tracker.enrich(daily_entry, daily_row)
    assert daily_row["since"]["runs_skipped"] == 2, daily_row["since"]
