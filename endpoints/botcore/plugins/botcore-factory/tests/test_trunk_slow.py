"""Tests for Local Trunk T1 Job 03: non-blocking slow-tier batch validation, single retry,
culprit binary search across all landings regardless of declared units, priority automatic
revert, green pointer advancement, crash recovery, and gateway issue-close / claim-release
settlement.

Every real-git test builds throwaway bare repositories in ``tmp_path`` with invented data only
and uses a local fake gateway port (zero live network or GitHub calls).
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import pytest
from conftest import REPO_ROOT, Run
from pydantic import ValidationError

from botcore_factory.adapter import FactoryConfig, UnitCheck
from botcore_factory.changes import ChangeSubmission, RevertRecord
from botcore_factory.events import lane_resume
from botcore_factory.fixture_parts import FixtureGitHub
from botcore_factory.fixture_world import FixtureWorld, load_fixture
from botcore_factory.lane import step as lane_step
from botcore_factory.real_gateway import GatewayBridge
from botcore_factory.real_github import GhGitHub
from botcore_factory.real_run import make_runner
from botcore_factory.real_world import real_world
from botcore_factory.runtime import Factory
from botcore_factory.trunk_git import BareTrunk, land_candidate
from botcore_factory.trunk_slow import bisect_culprit, extract_failing_unit
from botcore_factory.world import GatewayError, WorldError

LOCAL_TRUNK_FIXTURES = REPO_ROOT / "docs/features/active/local-trunk/scenarios/fixtures"

_UNITS_SCRIPT = """\
import pathlib

root = pathlib.Path(__file__).resolve().parent
print((root / "units.json").read_text(encoding="utf-8"))
"""

_FAST_CHECK_SCRIPT = """\
import pathlib
import sys

unit = sys.argv[1]
root = pathlib.Path.cwd()
if unit == "package:exporter":
    text = (root / "packages/exporter/src/rows.ts").read_text(encoding="utf-8")
    if "FAST_BUG" in text:
        print("FAIL fast exporter bug")
        sys.exit(1)
print(f"PASS fast {unit}")
"""

_SLOW_VALIDATE_SCRIPT = """\
import pathlib
import sys

log_path = pathlib.Path(sys.argv[1])
mode = sys.argv[2]
unit_filter = sys.argv[3] if len(sys.argv) > 3 else ""
root = pathlib.Path.cwd()

with log_path.open("a", encoding="utf-8") as handle:
    handle.write(f"{mode}:{unit_filter}\\n")

billing_text = (root / "packages/billing/src/invoice.ts").read_text(encoding="utf-8")
exporter_text = (root / "packages/exporter/src/rows.ts").read_text(encoding="utf-8")
broken_exporter = ("SLOW_BUG_EXPORTER" in billing_text) or ("SLOW_BUG_EXPORTER" in exporter_text)

if mode == "step":
    if unit_filter == "package:exporter" and broken_exporter:
        print("botcore-factory-unit: package:exporter")
        print("FAIL exports empty rows: hidden billing change broke exporter")
        sys.exit(1)
    print(f"PASS step {unit_filter}")
    sys.exit(0)

if broken_exporter:
    print("botcore-factory-unit: package:exporter")
    print("FAIL exports empty rows: hidden billing change broke exporter")
    print("FAILED tests/exporter.test.ts::test_empty_rows")
    sys.exit(1)
print("PASS full validate")
"""

_RETRY_ONCE_SCRIPT = """\
import pathlib
import sys

counter_file = pathlib.Path(sys.argv[1])
count = int(counter_file.read_text(encoding="utf-8").strip()) if counter_file.exists() else 0
count += 1
counter_file.write_text(str(count), encoding="utf-8")
if count == 1:
    print("botcore-factory-unit: package:exporter")
    print("FAIL transient flake on attempt 1")
    sys.exit(1)
print("PASS on retry")
"""

_BLOCKING_VALIDATE_SCRIPT = """\
import pathlib
import sys
import time

started = pathlib.Path(sys.argv[1])
release = pathlib.Path(sys.argv[2])
started.write_text("started\\n", encoding="utf-8")
deadline = time.monotonic() + 20.0
while not release.exists() and time.monotonic() < deadline:
    time.sleep(0.05)
print("PASS blocking validate")
"""


def _clean_git_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)


class RecordingGatewayGitHub(FixtureGitHub):
    """Fake gateway port recording ``close_issue`` and ``release_issue`` calls locally."""

    def __init__(
        self,
        store: FixtureWorld,
        *,
        fail_close_for: dict[int, list[GatewayError] | GatewayError] | None = None,
        fail_release_for: dict[int, list[GatewayError] | GatewayError] | None = None,
    ) -> None:
        super().__init__(store)
        self.closed_calls: list[dict[str, Any]] = []
        self.released_calls: list[dict[str, Any]] = []
        self._fail_close_for: dict[int, list[GatewayError]] = {
            k: (list(v) if isinstance(v, list) else [v]) for k, v in (fail_close_for or {}).items()
        }
        self._fail_release_for: dict[int, list[GatewayError]] = {
            k: (list(v) if isinstance(v, list) else [v])
            for k, v in (fail_release_for or {}).items()
        }

    def close_issue(
        self,
        number: int,
        *,
        commit: str,
        change: str,
        branch: str,
        machine: str,
        reason: str = "",
    ) -> None:
        queue = self._fail_close_for.get(number)
        if queue:
            raise queue.pop(0)
        self.closed_calls.append(
            {
                "number": number,
                "commit": commit,
                "change": change,
                "branch": branch,
                "machine": machine,
                "reason": reason,
            }
        )
        super().close_issue(
            number,
            commit=commit,
            change=change,
            branch=branch,
            machine=machine,
            reason=reason,
        )

    def release_issue(self, number: int, branch: str, machine: str, reason: str) -> bool:
        queue = self._fail_release_for.get(number)
        if queue:
            raise queue.pop(0)
        self.released_calls.append(
            {"number": number, "branch": branch, "machine": machine, "reason": reason}
        )
        issue = self.store.issue_data(number)
        issue["claim"] = "released"
        self.store.save()
        return True


def _setup_toy_trunk(tmp_path: Path) -> tuple[Path, Path, str]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    bare = tmp_path / "trunk.git"
    seed = tmp_path / "seed"
    seed.mkdir(parents=True, exist_ok=True)
    run = make_runner(str(tmp_path))
    run(["git", "init", "--bare", "--initial-branch=main", str(bare)])
    run(["git", "init", "--initial-branch=main", str(seed)])
    srun = make_runner(str(seed))
    srun(["git", "config", "user.name", "Owner Name"])
    srun(["git", "config", "user.email", "owner@example.test"])
    srun(["git", "remote", "add", "origin", str(bare)])

    units_json = {
        "units": [
            {"unit": "package:parser", "paths": ["packages/parser/**"], "dependsOn": []},
            {
                "unit": "package:exporter",
                "paths": ["packages/exporter/**"],
                "dependsOn": ["package:parser"],
            },
            {
                "unit": "package:web",
                "paths": ["apps/web/**"],
                "dependsOn": ["package:exporter"],
            },
            {"unit": "package:billing", "paths": ["packages/billing/**"], "dependsOn": []},
        ]
    }
    files = {
        "units.json": json.dumps(units_json, indent=2) + "\n",
        "units.py": _UNITS_SCRIPT,
        "check_fast.py": _FAST_CHECK_SCRIPT,
        "slow_validate.py": _SLOW_VALIDATE_SCRIPT,
        "retry_once.py": _RETRY_ONCE_SCRIPT,
        "blocking_validate.py": _BLOCKING_VALIDATE_SCRIPT,
        "docs/notes.md": "# Notes\n",
        "packages/parser/src/read.ts": "export const read = () => 'ok';\n",
        "packages/exporter/src/rows.ts": "export const rows = () => [];\n",
        "apps/web/src/index.ts": "export const app = () => 'web';\n",
        "packages/billing/src/invoice.ts": "export const invoice = () => 1;\n",
        "packages/billing/src/extra.ts": "export const extra = () => 2;\n",
    }
    for rel, content in files.items():
        path = seed / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    srun(["git", "add", "."])
    srun(["git", "commit", "-m", "chore: initial toy repo"])
    srun(["git", "push", "origin", "main"])
    base = srun(["git", "rev-parse", "HEAD"]).strip()
    return bare, seed, base


def _branch_commit(
    bare: Path,
    tmp_path: Path,
    name: str,
    base: str,
    files: dict[str, str],
    message: str,
) -> tuple[Path, str]:
    safe = name.replace("/", "-")
    wt = tmp_path / f"wt-{safe}"
    run = make_runner(str(tmp_path))
    run(["git", "clone", str(bare), str(wt)])
    wrun = make_runner(str(wt))
    wrun(["git", "config", "user.name", "Owner Name"])
    wrun(["git", "config", "user.email", "owner@example.test"])
    wrun(["git", "checkout", "-b", name, base])
    for rel, content in files.items():
        path = wt / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    wrun(["git", "add", "."])
    wrun(["git", "commit", "-m", message])
    head = wrun(["git", "rev-parse", "HEAD"]).strip()
    wrun(["git", "push", "origin", f"{head}:refs/factory/queue/{name}"])
    return wt, head


def _make_real_slow_factory(
    tmp_path: Path,
    bare: Path,
    seed: Path,
    *,
    issues: Sequence[dict[str, Any]],
    validate_cmd: list[str],
    config_extra: dict[str, Any] | None = None,
    gateway_failures: dict[str, dict[int, list[GatewayError] | GatewayError]] | None = None,
) -> tuple[Factory, RecordingGatewayGitHub, BareTrunk]:
    world_path = tmp_path / "fake-gateway-world.json"
    fx_world = FixtureWorld.create(
        world_path,
        {
            "repository": "example-org/toy-trunk",
            "now": "2030-03-04T10:00:00Z",
            "thisMachine": "trunk",
            "laneHost": "trunk",
            "issues": list(issues),
        },
    )
    gf = gateway_failures or {}
    fake_gh = RecordingGatewayGitHub(
        fx_world, fail_close_for=gf.get("close"), fail_release_for=gf.get("release")
    )
    cfg_kwargs: dict[str, Any] = {
        "landing": "trunk",
        "trunk_repo": str(bare),
        "trunk_owner_emails": ["owner@example.test"],
        "units": [sys.executable, "units.py"],
        "checks": [UnitCheck(name="unit", run=[sys.executable, "check_fast.py", "{unit}"])],
        "validate": validate_cmd,
    }
    if config_extra:
        cfg_kwargs.update(config_extra)
    cfg = FactoryConfig(**cfg_kwargs)
    real = real_world(seed, config=cfg)
    assert isinstance(real.trunk, BareTrunk)
    hybrid_world = dataclasses.replace(real, github=fake_gh)
    factory = Factory(hybrid_world, cfg, seed, tmp_path / "state")
    return factory, fake_gh, real.trunk


def _land_direct(
    factory: Factory,
    trunk: BareTrunk,
    *,
    branch: str,
    head: str,
    issues: Sequence[int | dict[str, Any]],
    units: Sequence[str],
    title: str,
) -> tuple[str, str]:
    at = "2030-03-04T10:01:00Z"
    rec = factory.changes.create_or_reuse_for_branch(
        ChangeSubmission(
            branch=branch,
            state="ready",
            head=head,
            base=trunk.tip(),
            issues=issues,
            title=title,
            units=units,
            at=at,
        )
    )
    change_id = str(rec["change"])
    landed = land_candidate(trunk, head, change=change_id)
    assert landed.landed, landed
    factory.changes.record_landing(
        change_id, commit=landed.commit, at=at, base=landed.base, tree=landed.tree
    )
    return change_id, landed.commit


def _step_until(factory: Factory, predicate: Callable[[], bool], *, timeout: float = 45.0) -> None:
    """Drive non-blocking lane steps until ``predicate()`` becomes True."""
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError(
                f"Timed out waiting for lane condition; state={factory.store.read()['lane']}"
            )
        lane_step(factory)
        if not predicate():
            time.sleep(0.05)


def _seed_four_change_batch(
    factory: Factory, trunk: BareTrunk, bare: Path, tmp_path: Path, base: str
) -> tuple[tuple[str, str, str, str], tuple[str, str, str, str]]:
    """Land 4 real commits where c-2 declares package:billing yet breaks package:exporter."""
    specs = [
        (
            "fix/billing-clean",
            {"packages/billing/src/extra.ts": "export const extra = () => 20;\n"},
            "fix: clean billing tweak\n\nFound-by: check logic #301",
            [301],
            ["package:billing"],
            "Clean billing tweak",
        ),
        (
            "fix/billing-breaks-exporter",
            {
                "packages/billing/src/invoice.ts": (
                    "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"
                )
            },
            "fix: invoice format\n\nFound-by: check logic #302",
            [302],
            ["package:billing"],
            "Invoice format",
        ),
        (
            "docs/notes-update",
            {"docs/notes.md": "# Notes\n\nUpdated.\n"},
            "docs: update notes",
            [303],
            [],
            "Update notes",
        ),
        (
            "feat/web-copy",
            {"apps/web/src/index.ts": "export const app = () => 'web-v2';\n"},
            "feat: update web copy",
            [304],
            ["package:web"],
            "Update web copy",
        ),
    ]
    change_ids: list[str] = []
    commits: list[str] = []
    parent = base
    for branch, files, msg, issues, units, title in specs:
        _, head = _branch_commit(bare, tmp_path, branch, parent, files, msg)
        cid, landed = _land_direct(
            factory, trunk, branch=branch, head=head, issues=issues, units=units, title=title
        )
        change_ids.append(cid)
        commits.append(landed)
        parent = landed
    return (
        (change_ids[0], change_ids[1], change_ids[2], change_ids[3]),
        (commits[0], commits[1], commits[2], commits[3]),
    )


def test_extract_failing_unit_security_and_bisect_culprit_tip_verification() -> None:
    known = ["package:billing", "package:exporter"]
    assert (
        extract_failing_unit(
            "botcore-factory-unit: package:exporter\nFAIL exports empty rows", known
        )
        == "package:exporter"
    )
    # Rejects CLI flag injection, ordinary "Unit: ms" lines, unknown units, and passing lines.
    assert extract_failing_unit("botcore-factory-unit: --evil-flag", known) is None
    assert extract_failing_unit("Unit: ms\nFAIL something broke", known) is None
    assert extract_failing_unit("botcore-factory-unit: package:unknown", known) is None
    assert (
        extract_failing_unit(
            "PASS package:billing\nFAIL package:exporter: exports empty rows", known
        )
        == "package:exporter"
    )
    assert extract_failing_unit("PASS package:billing\nFAIL unrelated", known) is None

    # Always-passing probe returns None instead of blaming commits[-1].
    commits = ["c1", "c2", "c3", "c4"]
    culprit_none, _ = bisect_culprit(commits, green="c0", probe=lambda _: True)
    assert culprit_none is None

    # Halving a 4-landing batch where index 1 fails finds c2.
    culprit, probes = bisect_culprit(commits, green="c0", probe=lambda c: c in ("c0", "c1"))
    assert culprit == "c2"
    assert len(probes) <= 3  # tip check + at most log2(4) = 2 bisect probes.

    # Batch of 1 verifies both tip fails and green passes.
    culprit_one, probes_one = bisect_culprit(["c1"], green="c0", probe=lambda c: c == "c0")
    assert culprit_one == "c1"
    assert probes_one == [("c1", False), ("c0", True)]

    # Pre-existing failure at green blames nobody.
    culprit_pre, _ = bisect_culprit(["c1", "c2"], green="c0", probe=lambda _: False)
    assert culprit_pre is None


def test_real_trunk_twice_failing_batch_culprit_declared_different_unit_reverts_ahead_of_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    slow_log = tmp_path / "slow-calls.log"
    factory, fake_gh, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[{"number": n, "state": "open", "claim": "held"} for n in range(301, 306)],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        config_extra={
            "slow_step": [sys.executable, "slow_validate.py", str(slow_log), "step", "{unit}"]
        },
    )
    trunk.set_green(base)
    (c1, c2, c3, c4), (_, commit2, _, commit4) = _seed_four_change_batch(
        factory, trunk, bare, tmp_path, base
    )

    # Start an already-ready in-flight change when the slow failure hits, verifying it waits
    # during both searching and reverting so the automatic revert lands strictly ahead of it.
    _, h5 = _branch_commit(
        bare,
        tmp_path,
        "feat/in-flight-parser",
        commit4,
        {"packages/parser/src/read.ts": "export const read = () => 'v2';\n"},
        "feat: parser v2",
    )
    c5 = str(
        factory.changes.create_or_reuse_for_branch(
            ChangeSubmission(
                branch="feat/in-flight-parser",
                state="ready",
                head=h5,
                base=commit4,
                issues=[305],
                title="Parser v2",
                units=["package:parser"],
                at="2030-03-04T10:02:00Z",
            )
        )["change"]
    )
    remote_publishes: list[dict[str, Any]] = []
    monkeypatch.setattr(
        "botcore_factory.handoff.publish_remote_ejection",
        lambda *_a, **kw: remote_publishes.append(kw),
    )

    with factory.store.update("seed culprit cell") as state:
        state["cells"].append(
            {
                "branch": "fix/billing-breaks-exporter",
                "change": c2,
                "issues": [302],
                "thread": "thread-culprit",
                "machine": "private-hostname-secret",
                "claimMachine": "alias-trunk",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "landed",
                "landedCommit": commit2,
                "ejections": 0,
            }
        )

    # Wait until the 2nd validate attempt fails and enters searching, then enqueue c-5 as ready.
    _step_until(
        factory,
        lambda: (factory.store.read()["lane"].get("slow") or {}).get("state") == "searching",
    )
    with factory.store.update("seed ready in-flight entry during searching") as state:
        state["queue"].append(
            {
                "change": c5,
                "branch": "feat/in-flight-parser",
                "head": h5,
                "base": commit4,
                "candidate": h5,
                "candidateBase": commit4,
                "attempt": 1,
                "state": "ready",
                "issues": [305],
                "changed": ["packages/parser/src/read.ts"],
            }
        )

    # Wait until revert lands, c-5 lands after it, and green advances past the revert.
    _step_until(
        factory,
        lambda: (
            trunk.green() not in (None, base)
            and (factory.changes.get(c5) or {}).get("state") == "landed"
            and not factory.store.read()["lane"].get("pendingSettlements")
        ),
    )

    culprit_rec = factory.changes.get(c2)
    assert culprit_rec is not None and culprit_rec["state"] == "reverted"
    revert_id = culprit_rec["revertedBy"]
    revert_rec = factory.changes.get(revert_id)
    assert revert_rec is not None and revert_rec["reverts"] == c2
    revert_commit = revert_rec["landed"]["commit"]
    c5_commit = factory.changes.get(c5)["landed"]["commit"]  # type: ignore[index]

    commits_since_base = trunk.commits_between(base, trunk.tip())
    assert commits_since_base.index(revert_commit) < commits_since_base.index(c5_commit)

    # 2 full runs (initial + retry), bisect ran ONLY step:package:exporter, then passing full.
    calls = slow_log.read_text(encoding="utf-8").splitlines()
    assert calls[:2] == ["full:", "full:"]
    step_calls = [line for line in calls[2:] if line.startswith("step:")]
    assert step_calls and all(line == "step:package:exporter" for line in step_calls)

    # Multi-line failure details, log file, counted ejection, remote handoff publish, claims.
    ej = culprit_rec["ejections"][0]
    assert ej["cause"] == "slow-check-failed" and ej["unit"] == "package:exporter"
    assert ej["logPath"].startswith("slow/") and (factory.store.root / ej["logPath"]).exists()
    state = factory.store.read()
    ev = next(e for e in state["events"] if e["type"] == "ejected" and e.get("change") == c2)
    assert ev["reason"] == "slow-check-failed"
    assert any("test_empty_rows" in line for line in ev["lines"])
    assert remote_publishes and remote_publishes[0]["cause"] == "slow-check-failed"
    assert culprit_rec["claim"] == "held" and fake_gh.get_issue(302).state.lower() == "open"
    assert {301, 303, 304}.issubset({row["number"] for row in fake_gh.closed_calls})
    assert 302 not in {row["number"] for row in fake_gh.closed_calls}
    assert all(factory.changes.get(cid)["claim"] == "released" for cid in (c1, c3, c4))  # type: ignore[index]


def test_real_trunk_non_blocking_slow_allows_fast_landing_and_runs_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    started = tmp_path / "validate-started.txt"
    release = tmp_path / "validate-release.txt"
    install_marker = tmp_path / "install-ran.txt"
    factory, _, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[
            {"number": 351, "state": "open", "claim": "held"},
            {"number": 352, "state": "open", "claim": "held"},
        ],
        config_extra={
            "install": [
                sys.executable,
                "-c",
                f"import pathlib; pathlib.Path({str(install_marker)!r}).write_text('ok')",
            ]
        },
        validate_cmd=[sys.executable, "blocking_validate.py", str(started), str(release)],
    )
    trunk.set_green(base)

    _, h1 = _branch_commit(
        bare, tmp_path, "docs/one", base, {"docs/notes.md": "# One\n"}, "docs: one"
    )
    _, commit1 = _land_direct(
        factory, trunk, branch="docs/one", head=h1, issues=[351], units=[], title="One"
    )

    # First step starts slow validate in the background and returns immediately.
    lane_step(factory)
    assert factory.store.read()["lane"]["slow"]["state"] == "running"
    deadline = time.monotonic() + 10.0
    while not started.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert started.exists()
    assert install_marker.exists()  # Adapter's install ran before validate.

    # While slow validate is still running on commit1, a fast-tier change lands on main!
    _, h2 = _branch_commit(
        bare, tmp_path, "docs/two", commit1, {"docs/notes.md": "# Two\n"}, "docs: two"
    )
    c2 = str(
        factory.changes.create_or_reuse_for_branch(
            ChangeSubmission(
                branch="docs/two",
                state="queued",
                head=h2,
                base=commit1,
                issues=[352],
                title="Two",
                units=[],
                at="2030-03-04T10:02:00Z",
            )
        )["change"]
    )
    with factory.store.update("queue docs/two while slow runs") as state:
        state["queue"].append(
            {
                "change": c2,
                "branch": "docs/two",
                "head": h2,
                "base": commit1,
                "attempt": 1,
                "state": "queued",
                "issues": [352],
                "changed": ["docs/notes.md"],
            }
        )
    for _ in range(3):
        lane_step(factory)
    assert (factory.changes.get(c2) or {}).get("state") == "landed"
    assert trunk.tip() != commit1
    assert factory.store.read()["lane"]["slow"]["state"] == "running"

    # Release the slow run -> green moves to commit1 first, then a second run covers c2.
    release.write_text("go\n", encoding="utf-8")
    _step_until(factory, lambda: trunk.green() == trunk.tip())


def test_real_trunk_batch_of_one_and_retry_pass_reverts_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    # Part A: batch of one fails twice -> reverts.
    bare_a, seed_a, base_a = _setup_toy_trunk(tmp_path / "one")
    slow_log = tmp_path / "one-slow.log"
    factory_a, fake_gh_a, trunk_a = _make_real_slow_factory(
        tmp_path / "one",
        bare_a,
        seed_a,
        issues=[{"number": 401, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        config_extra={
            "slow_step": [sys.executable, "slow_validate.py", str(slow_log), "step", "{unit}"]
        },
    )
    trunk_a.set_green(base_a)
    _, h1 = _branch_commit(
        bare_a,
        tmp_path / "one",
        "fix/only-change",
        base_a,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: only change\n\nFound-by: check logic #401",
    )
    c1, _ = _land_direct(
        factory_a,
        trunk_a,
        branch="fix/only-change",
        head=h1,
        issues=[401],
        units=["package:billing"],
        title="Only change",
    )
    _step_until(factory_a, lambda: trunk_a.green() not in (None, base_a))
    rec_a = factory_a.changes.get(c1)
    assert rec_a is not None and rec_a["state"] == "reverted" and rec_a["claim"] == "held"
    assert fake_gh_a.closed_calls == []

    # Part B: attempt 1 fails, retry passes -> zero reverts, green moves, issue closes.
    bare_b, seed_b, base_b = _setup_toy_trunk(tmp_path / "retry")
    counter = tmp_path / "retry-count.txt"
    factory_b, fake_gh_b, trunk_b = _make_real_slow_factory(
        tmp_path / "retry",
        bare_b,
        seed_b,
        issues=[{"number": 501, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "retry_once.py", str(counter)],
    )
    trunk_b.set_green(base_b)
    _, h2 = _branch_commit(
        bare_b,
        tmp_path / "retry",
        "feat/clean-but-flaky",
        base_b,
        {"docs/notes.md": "# Flake\n"},
        "docs: flake test",
    )
    c2, commit2 = _land_direct(
        factory_b,
        trunk_b,
        branch="feat/clean-but-flaky",
        head=h2,
        issues=[501],
        units=[],
        title="Flake test",
    )
    _step_until(factory_b, lambda: trunk_b.green() == commit2)
    assert int(counter.read_text(encoding="utf-8").strip()) == 2
    assert len(factory_b.changes.all_changes()) == 1
    assert (factory_b.changes.get(c2) or {}).get("claim") == "released"
    assert [row["number"] for row in fake_gh_b.closed_calls] == [501]
    assert factory_b.store.read()["events"] == []


def test_real_trunk_revert_conflict_and_revert_message_sanitization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    slow_log = tmp_path / "slow-conflict.log"
    factory, fake_gh, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[
            {"number": 601, "state": "open", "claim": "held"},
            {"number": 602, "state": "open", "claim": "held"},
        ],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        config_extra={
            "slow_step": [sys.executable, "slow_validate.py", str(slow_log), "step", "{unit}"]
        },
    )
    trunk.set_green(base)

    _, h1 = _branch_commit(
        bare,
        tmp_path,
        "fix/line1-bug",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: line 1 bug\n\nFound-by: check logic #601",
    )
    c1, commit1 = _land_direct(
        factory,
        trunk,
        branch="fix/line1-bug",
        head=h1,
        issues=[601],
        units=["package:billing"],
        title="Line 1 bug",
    )

    # Verify revert candidate sanitizes closing keywords and Co-authored-by from reason.
    clean_rev = trunk.build_revert_candidate(
        commit1,
        commit1,
        change="c-99",
        reverts=c1,
        reason="FAIL closes #601 and fixes #602\nCo-authored-by: Bot <bot@example.test>",
    )
    assert clean_rev.clean
    rev_msg = make_runner(str(bare))(
        ["git", "--git-dir", str(bare), "log", "-1", "--format=%B", clean_rev.commit]
    )
    assert "closes #601" not in rev_msg.lower()
    assert "fixes #602" not in rev_msg.lower()
    assert "Co-authored-by:" not in rev_msg
    assert "Refs #601" in rev_msg and "Refs #602" in rev_msg

    # Land conflicting follow-up on same line -> automatic revert conflicts, leaves green intact.
    _, h2 = _branch_commit(
        bare,
        tmp_path,
        "fix/line1-follow",
        commit1,
        {
            "packages/billing/src/invoice.ts": (
                "export const invoice = () => 'SLOW_BUG_EXPORTER_V2';\n"
            )
        },
        "fix: line 1 follow\n\nFound-by: check logic #602",
    )
    _, commit2 = _land_direct(
        factory,
        trunk,
        branch="fix/line1-follow",
        head=h2,
        issues=[602],
        units=["package:billing"],
        title="Line 1 follow",
    )

    _step_until(
        factory,
        lambda: (factory.store.read()["lane"].get("slow") or {}).get("state") == "unrepairable",
    )
    assert trunk.green() == base and trunk.tip() == commit2
    assert (factory.changes.get(c1) or {}).get("state") == "landed"
    slow = factory.store.read()["lane"]["slow"]
    assert "conflicts" in slow["reason"] and slow["suggestion"]
    assert fake_gh.closed_calls == []


def test_settlement_recovery_claim_machine_not_holder_and_multi_claim_lost(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    slow_log = tmp_path / "slow-settle.log"
    factory, fake_gh, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[
            {"number": 701, "state": "open", "claim": "held"},
            {"number": 702, "state": "open", "claim": "held"},
            {"number": 703, "state": "open", "claim": "held"},
            {"number": 704, "state": "open", "claim": "held"},
        ],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        gateway_failures={
            "close": {
                # Transient error on first try -> recovers on lane-resume even when green == tip.
                701: [
                    GatewayError(
                        "GATEWAY_UNAVAILABLE",
                        "gateway down",
                        suggestion="Restart gateway and run lane-resume",
                    )
                ],
                703: [GatewayError("CLAIM_LOST", "claim gone on 703")],
                704: [GatewayError("CLAIM_LOST", "claim gone on 704")],
            }
        },
    )
    trunk.set_green(base)

    _, h1 = _branch_commit(
        bare, tmp_path, "feat/close-mention", base, {"docs/notes.md": "# One\n"}, "feat: one"
    )
    c1, commit1 = _land_direct(
        factory,
        trunk,
        branch="feat/close-mention",
        head=h1,
        issues=[{"number": 701, "closes": True}, {"number": 702, "closes": False}],
        units=[],
        title="Close and mention",
    )
    _, h2 = _branch_commit(
        bare, tmp_path, "feat/multi-lost", commit1, {"docs/notes.md": "# Two\n"}, "feat: two"
    )
    c2, commit2 = _land_direct(
        factory,
        trunk,
        branch="feat/multi-lost",
        head=h2,
        issues=[703, 704],
        units=[],
        title="Multi claim lost",
    )
    with factory.store.update(
        "seed cell with distinct private hostname and public claim alias"
    ) as s:
        s["cells"].append(
            {
                "branch": "feat/close-mention",
                "change": c1,
                "issues": [701],
                "machine": "private-box-secret",
                "claimMachine": "host-public99",
                "state": "landed",
                "landedCommit": commit1,
                "ejections": 0,
            }
        )

    # First slow pass hits transient gateway error on 701 and pauses with pendingSettlements.
    _step_until(factory, lambda: factory.store.read()["lane"]["paused"])
    assert trunk.green() == commit2
    assert factory.store.read()["lane"].get("pendingSettlements")

    # Resume and step: pending settlement retries and finishes even though green == tip!
    lane_resume(factory, "gateway back")
    lane_step(factory)
    assert not factory.store.read()["lane"].get("pendingSettlements")
    assert [row["number"] for row in fake_gh.closed_calls] == [701]
    # Used public claimMachine alias, never raw private hostname!
    assert fake_gh.closed_calls[0]["machine"] == "host-public99"
    assert fake_gh.released_calls[0]["machine"] == "host-public99"
    assert fake_gh.get_issue(701).state.lower() == "closed"
    assert fake_gh.get_issue(702).state.lower() == "open"
    # Both CLAIM_LOST notes on c2 were preserved (not overwritten).
    rec2 = factory.changes.get(c2)
    assert rec2 is not None
    note_texts = [n["text"] for n in rec2["notes"]]
    assert any("#703" in t for t in note_texts) and any("#704" in t for t in note_texts)


def test_settlement_refuses_same_branch_not_holder_and_machine_mode_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    # Machine-mode guard refuses instead of running repo code directly as the lane user.
    bare_m, seed_m, base_m = _setup_toy_trunk(tmp_path / "mach")
    factory_m, _, trunk_m = _make_real_slow_factory(
        tmp_path / "mach",
        bare_m,
        seed_m,
        issues=[{"number": 750, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "pass"],
        config_extra={"validate_in": "machine"},
    )
    trunk_m.set_green(base_m)
    _, hm = _branch_commit(
        bare_m, tmp_path / "mach", "docs/m", base_m, {"docs/notes.md": "# M\n"}, "docs: m"
    )
    _land_direct(factory_m, trunk_m, branch="docs/m", head=hm, issues=[750], units=[], title="M")
    lane_step(factory_m)
    assert factory_m.store.read()["lane"]["paused"] is True
    assert "validate_in" in (factory_m.store.read()["lane"]["pauseReason"] or "")

    # Same-branch NOT_HOLDER raises LaneTrouble instead of silently dropping the claim.
    bare_h, seed_h, base_h = _setup_toy_trunk(tmp_path / "holder")
    factory_h, _, trunk_h = _make_real_slow_factory(
        tmp_path / "holder",
        bare_h,
        seed_h,
        issues=[{"number": 751, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "pass"],
        gateway_failures={
            "release": {
                751: [
                    GatewayError(
                        "NOT_HOLDER",
                        "wrong machine alias",
                        details={"holder": {"branch": "docs/h", "machine": "host-other"}},
                    )
                ]
            }
        },
    )
    trunk_h.set_green(base_h)
    _, hh = _branch_commit(
        bare_h, tmp_path / "holder", "docs/h", base_h, {"docs/notes.md": "# H\n"}, "docs: h"
    )
    _land_direct(factory_h, trunk_h, branch="docs/h", head=hh, issues=[751], units=[], title="H")
    _step_until(factory_h, lambda: factory_h.store.read()["lane"]["paused"])
    assert "NOT_HOLDER" in (factory_h.store.read()["lane"]["pauseReason"] or "")


def test_revert_crash_recovery_refuses_revert_of_revert_and_log_path_containment(
    tmp_path: Path, example_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    # 1. Fixture path traversal in logPath is refused.
    bad_data = load_fixture(
        LOCAL_TRUNK_FIXTURES / "red.json",
        "trunk.json",
        {
            "slowRuns": [
                {
                    "at": "0000000000000000000000000000000000000106",
                    "result": "failed",
                    "unit": "package:exporter",
                    "detail": "exports empty rows",
                    "failsFrom": "0000000000000000000000000000000000000103",
                    "logPath": "../escaped.log",
                }
            ]
        },
    )
    bad_run = Run(tmp_path / "traversal", bad_data, example_repo)
    lane_step(bad_run.factory())
    assert bad_run.state()["lane"]["paused"] is True
    assert not (tmp_path / "traversal" / "state" / "escaped.log").exists()

    # 2. Failed automatic revert is NOT itself auto-reverted (leaves green untouched).
    revert_fail_data = load_fixture(
        LOCAL_TRUNK_FIXTURES / "red.json",
        "trunk.json",
        {
            "trunk": {
                "main": "0000000000000000000000000000000000000107",
                "green": "0000000000000000000000000000000000000102",
            },
            "changes": [
                {
                    "change": "c-61",
                    "branch": "fix/export-empty-rows",
                    "issues": [204],
                    "state": "reverted",
                    "revertedBy": "c-65",
                    "commit": "0000000000000000000000000000000000000103",
                },
                {
                    "change": "c-65",
                    "branch": "revert/c-61",
                    "reverts": "c-61",
                    "state": "landed",
                    "commit": "0000000000000000000000000000000000000107",
                },
            ],
            "slowRuns": [
                {
                    "at": "0000000000000000000000000000000000000107",
                    "result": "failed",
                    "unit": "package:web",
                    "detail": "broke after revert",
                    "failsFrom": "0000000000000000000000000000000000000107",
                    "logPath": "slow/run-32/final.log",
                }
            ],
        },
    )
    rev_run = Run(tmp_path / "no-rev-rev", revert_fail_data, example_repo)
    lane_step(rev_run.factory())
    lane_step(rev_run.factory())
    assert rev_run.state()["lane"]["slow"]["state"] == "unrepairable"
    assert "revert a revert" in rev_run.state()["lane"]["slow"]["reason"]
    assert rev_run.world_data()["trunk"]["green"].endswith("0102")

    # 3. Crash after revert CAS reconciles records and ejection idempotently without rebuilding.
    bare, seed, base = _setup_toy_trunk(tmp_path / "crash")
    factory, _, trunk = _make_real_slow_factory(
        tmp_path / "crash",
        bare,
        seed,
        issues=[{"number": 801, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "pass"],
    )
    trunk.set_green(base)
    _, h1 = _branch_commit(
        bare,
        tmp_path / "crash",
        "fix/crash-cas",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: crash test\n\nFound-by: check logic #801",
    )
    c1, commit1 = _land_direct(
        factory,
        trunk,
        branch="fix/crash-cas",
        head=h1,
        issues=[801],
        units=["package:billing"],
        title="Crash test",
    )
    # Simulate CAS landing the revert commit before state.json and culprit record updated.
    rev_cand = trunk.build_revert_candidate(commit1, commit1, change="c-2", reverts=c1)
    assert rev_cand.clean
    factory.changes.create_revert(
        RevertRecord(
            reverts=c1,
            branch=f"revert/{c1}",
            title="Revert Crash test",
            base=commit1,
            candidate=rev_cand.commit,
            tree=rev_cand.tree,
            state="reverting",
            change_id="c-2",
            at="2030-03-04T10:03:00Z",
        )
    )
    assert trunk.compare_and_swap("refs/heads/main", rev_cand.commit, commit1).landed
    with factory.store.update("simulate crash right after CAS") as state:
        state["lane"]["slow"] = {
            "state": "reverting",
            "culpritChange": c1,
            "culpritCommit": commit1,
            "unit": "package:exporter",
            "detail": "exports empty rows",
            "logPath": "slow/run-1/final.log",
        }

    lane_step(factory)
    assert (factory.changes.get("c-2") or {}).get("state") == "landed"
    assert (factory.changes.get(c1) or {}).get("state") == "reverted"
    assert (factory.changes.get(c1) or {}).get("revertedBy") == "c-2"
    assert any(
        e.get("type") == "ejected" and e.get("change") == c1 for e in factory.store.read()["events"]
    )


def test_slow_step_validation_and_real_github_close_issue_gateway_call() -> None:
    with pytest.raises(ValidationError, match=r"\{unit\}"):
        FactoryConfig(slow_step=["pnpm", "verify"])

    cfg = FactoryConfig(slow_step=["pnpm", "verify", "--unit", "{unit}"])
    assert cfg.slow_step == ["pnpm", "verify", "--unit", "{unit}"]

    recorded: list[tuple[str, dict[str, Any]]] = []

    class FakeGatewayBridge(GatewayBridge):
        def __init__(self) -> None:
            super().__init__(None)

        def call(self, command: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
            recorded.append((command, dict(args or {})))
            return {"closed": True}

    gh = GhGitHub(
        lambda *_a, **_kw: "",
        gateway=FakeGatewayBridge(),
        repository="example-org/example-repo",
    )
    gh.close_issue(
        205,
        commit="0" * 39 + "7",
        change="c-62",
        branch="fix/billing-rounding",
        machine="trunk",
        reason="passed full suite",
    )
    assert recorded == [
        (
            "issue-close",
            {
                "repo": "example-org/example-repo",
                "number": 205,
                "commit": "0" * 39 + "7",
                "change": "c-62",
                "holder": {"branch": "fix/billing-rounding", "machine": "trunk"},
                "reason": "passed full suite",
            },
        )
    ]


def test_search_probe_records_probing_commit_before_start_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    slow_log = tmp_path / "probe-start-fail.log"
    factory, _, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[
            {"number": 801, "state": "open", "claim": "held"},
            {"number": 802, "state": "open", "claim": "held"},
        ],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        config_extra={
            "slow_step": [sys.executable, "slow_validate.py", str(slow_log), "step", "{unit}"]
        },
    )
    trunk.set_green(base)
    _, h1 = _branch_commit(
        bare,
        tmp_path,
        "fix/billing-c1",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: billing c1\n\nFound-by: check logic #801",
    )
    c1, commit1 = _land_direct(
        factory,
        trunk,
        branch="fix/billing-c1",
        head=h1,
        issues=[801],
        units=["package:billing"],
        title="Billing c1",
    )
    _, h2 = _branch_commit(
        bare, tmp_path, "docs/clean-c2", commit1, {"docs/notes.md": "# Clean\n"}, "docs: clean c2"
    )
    _, commit2 = _land_direct(
        factory,
        trunk,
        branch="docs/clean-c2",
        head=h2,
        issues=[802],
        units=[],
        title="Clean c2",
    )

    real_start = factory.world.processes.start_job
    failed_once = {"done": False}

    def flaky_start(argv: list[str], cwd: Any, **kwargs: Any) -> str:
        # Fail once when starting search-2 (the first bisect probe at commit1 after tipVerified).
        if not failed_once["done"] and str(kwargs.get("log", "")).endswith("search-2.log"):
            failed_once["done"] = True
            raise WorldError("transient node unavailable while starting search-2")
        return real_start(argv, cwd, **kwargs)

    monkeypatch.setattr(factory.world.processes, "start_job", flaky_start)

    _step_until(factory, lambda: factory.store.read()["lane"]["paused"])
    slow = factory.store.read()["lane"]["slow"]
    assert slow["state"] == "searching"
    assert slow["tipVerified"] is True
    # probingCommit must already point to commit1 (mid=0), never stale commit2!
    assert slow["probingCommit"] == commit1
    assert "handle" not in slow

    lane_resume(factory, "node back")
    _step_until(factory, lambda: (factory.changes.get(c1) or {}).get("state") == "reverted")
    assert (factory.changes.get(c1) or {}).get("state") == "reverted"
    assert trunk.tip() != commit2


def test_settlement_checkpoints_pending_before_set_green_and_guards_set_green_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    factory, fake_gh, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[{"number": 811, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "print('PASS')"],
    )
    trunk.set_green(base)
    _, h1 = _branch_commit(
        bare, tmp_path, "docs/checkpoint", base, {"docs/notes.md": "# Checkpoint\n"}, "docs: cp"
    )
    _, commit1 = _land_direct(
        factory,
        trunk,
        branch="docs/checkpoint",
        head=h1,
        issues=[811],
        units=[],
        title="Checkpoint",
    )

    real_set_green = trunk.set_green
    seen_on_disk: list[bool] = []
    failed_once = {"done": False}

    def guarded_set_green(commit: str) -> None:
        disk_state = json.loads(factory.store.state_path.read_text(encoding="utf-8"))
        pending = disk_state.get("lane", {}).get("pendingSettlements") or []
        seen_on_disk.append(any(item.get("tip") == commit for item in pending))
        if not failed_once["done"]:
            failed_once["done"] = True
            raise WorldError("simulated refs/factory/green lock contention")
        real_set_green(commit)

    monkeypatch.setattr(trunk, "set_green", guarded_set_green)

    _step_until(factory, lambda: factory.store.read()["lane"]["paused"])
    assert seen_on_disk == [True]
    assert trunk.green() == base
    assert fake_gh.closed_calls == []
    assert fake_gh.released_calls == []

    lane_resume(factory, "ref lock cleared")
    lane_step(factory)
    assert trunk.green() == commit1
    assert [row["number"] for row in fake_gh.closed_calls] == [811]
    assert [row["number"] for row in fake_gh.released_calls] == [811]
    assert not factory.store.read()["lane"].get("pendingSettlements")


def test_revert_crash_recovery_after_revert_row_landed_and_after_record_reverted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    # Subcase A: crash after revert row transitioned to state='landed' before record_reverted.
    bare_a, seed_a, base_a = _setup_toy_trunk(tmp_path / "after-landed")
    factory_a, _, trunk_a = _make_real_slow_factory(
        tmp_path / "after-landed",
        bare_a,
        seed_a,
        issues=[{"number": 821, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "pass"],
    )
    trunk_a.set_green(base_a)
    _, ha = _branch_commit(
        bare_a,
        tmp_path / "after-landed",
        "fix/crash-landed",
        base_a,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: crash landed\n\nFound-by: check logic #821",
    )
    c1a, commit1a = _land_direct(
        factory_a,
        trunk_a,
        branch="fix/crash-landed",
        head=ha,
        issues=[821],
        units=["package:billing"],
        title="Crash landed",
    )
    rev_a = trunk_a.build_revert_candidate(commit1a, commit1a, change="c-2", reverts=c1a)
    assert rev_a.clean
    factory_a.changes.create_revert(
        RevertRecord(
            reverts=c1a,
            branch=f"revert/{c1a}",
            title="Revert Crash landed",
            base=commit1a,
            commit=rev_a.commit,
            tree=rev_a.tree,
            state="landed",
            change_id="c-2",
            at="2030-03-04T10:03:00Z",
        )
    )
    assert trunk_a.compare_and_swap("refs/heads/main", rev_a.commit, commit1a).landed
    with factory_a.store.update("simulate crash between record_landing and record_reverted") as st:
        st["lane"]["slow"] = {
            "state": "reverting",
            "culpritChange": c1a,
            "culpritCommit": commit1a,
            "unit": "package:exporter",
            "detail": "exports empty rows",
            "logPath": "slow/run-1/final.log",
        }
    lane_step(factory_a)
    assert (factory_a.changes.get(c1a) or {}).get("state") == "reverted"
    assert (factory_a.changes.get(c1a) or {}).get("revertedBy") == "c-2"
    assert len(factory_a.changes.all_changes()) == 2
    assert any(
        e.get("type") == "ejected" and e.get("change") == c1a
        for e in factory_a.store.read()["events"]
    )

    # Subcase B: crash after record_reverted ran, before state.json saved ejected event & cell.
    bare_b, seed_b, base_b = _setup_toy_trunk(tmp_path / "after-reverted")
    factory_b, _, trunk_b = _make_real_slow_factory(
        tmp_path / "after-reverted",
        bare_b,
        seed_b,
        issues=[{"number": 822, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "pass"],
    )
    trunk_b.set_green(base_b)
    _, hb = _branch_commit(
        bare_b,
        tmp_path / "after-reverted",
        "fix/crash-reverted",
        base_b,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: crash reverted\n\nFound-by: check logic #822",
    )
    c1b, commit1b = _land_direct(
        factory_b,
        trunk_b,
        branch="fix/crash-reverted",
        head=hb,
        issues=[822],
        units=["package:billing"],
        title="Crash reverted",
    )
    rev_b = trunk_b.build_revert_candidate(commit1b, commit1b, change="c-2", reverts=c1b)
    assert rev_b.clean
    factory_b.changes.create_revert(
        RevertRecord(
            reverts=c1b,
            branch=f"revert/{c1b}",
            title="Revert Crash reverted",
            base=commit1b,
            commit=rev_b.commit,
            tree=rev_b.tree,
            state="landed",
            change_id="c-2",
            at="2030-03-04T10:03:00Z",
        )
    )
    assert trunk_b.compare_and_swap("refs/heads/main", rev_b.commit, commit1b).landed
    factory_b.changes.record_reverted(
        c1b,
        reverted_by="c-2",
        attempt=1,
        cause="slow-check-failed",
        detail="exports empty rows",
        at="2030-03-04T10:03:01Z",
        log="slow/run-1/final.log",
        unit="package:exporter",
    )
    with factory_b.store.update("simulate crash between record_reverted and state save") as st:
        st["cells"].append(
            {
                "branch": "fix/crash-reverted",
                "change": c1b,
                "issues": [822],
                "machine": "trunk",
                "state": "landed",
                "landedCommit": commit1b,
                "ejections": 0,
            }
        )
        st["lane"]["slow"] = {
            "state": "reverting",
            "culpritChange": c1b,
            "culpritCommit": commit1b,
            "unit": "package:exporter",
            "detail": "exports empty rows",
            "logPath": "slow/run-1/final.log",
        }
    lane_step(factory_b)
    st_b = factory_b.store.read()
    assert "slow" not in st_b["lane"]
    assert any(e.get("type") == "ejected" and e.get("change") == c1b for e in st_b["events"])
    cell_b = next(c for c in st_b["cells"] if c["branch"] == "fix/crash-reverted")
    assert cell_b["state"] == "ejected"
    assert cell_b["checkFailed"]["attempt"] == 1


def test_real_trunk_tip_verification_fallback_to_validate_and_unrepairable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    # Subcase A: slow_step passes at tip -> falls back to validate -> finds & reverts culprit.
    bare_a, seed_a, base_a = _setup_toy_trunk(tmp_path / "fallback")
    slow_log_a = tmp_path / "fallback-slow.log"
    factory_a, _, trunk_a = _make_real_slow_factory(
        tmp_path / "fallback",
        bare_a,
        seed_a,
        issues=[
            {"number": 831, "state": "open", "claim": "held"},
            {"number": 832, "state": "open", "claim": "held"},
        ],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log_a), "full"],
        config_extra={
            # slow_step always exits 0, so tip verification must fall back to full validate.
            "slow_step": [
                sys.executable,
                "-c",
                "import sys; print('PASS step', sys.argv[1])",
                "{unit}",
            ]
        },
    )
    trunk_a.set_green(base_a)
    _, h1a = _branch_commit(
        bare_a,
        tmp_path / "fallback",
        "fix/fallback-culprit",
        base_a,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: culprit\n\nFound-by: check logic #831",
    )
    c1a, _ = _land_direct(
        factory_a,
        trunk_a,
        branch="fix/fallback-culprit",
        head=h1a,
        issues=[831],
        units=["package:billing"],
        title="Culprit",
    )
    _, h2a = _branch_commit(
        bare_a,
        tmp_path / "fallback",
        "docs/fallback-ok",
        trunk_a.tip(),
        {"docs/notes.md": "# Ok\n"},
        "docs: ok",
    )
    _land_direct(
        factory_a,
        trunk_a,
        branch="docs/fallback-ok",
        head=h2a,
        issues=[832],
        units=[],
        title="Ok",
    )
    _step_until(factory_a, lambda: (factory_a.changes.get(c1a) or {}).get("state") == "reverted")
    assert (factory_a.changes.get(c1a) or {}).get("state") == "reverted"

    # Subcase B: validate fails twice then both slow_step and validate pass at tip -> unrepairable.
    bare_b, seed_b, base_b = _setup_toy_trunk(tmp_path / "transient")
    counter = tmp_path / "fail-twice-then-pass.txt"
    fail_twice_script = (
        "import pathlib, sys\n"
        "p = pathlib.Path(sys.argv[1])\n"
        "n = int(p.read_text().strip()) if p.exists() else 0\n"
        "n += 1\n"
        "p.write_text(str(n))\n"
        "if n <= 2:\n"
        "    print('botcore-factory-unit: package:exporter')\n"
        "    print('FAIL transient double flake')\n"
        "    sys.exit(1)\n"
        "print('PASS now')\n"
    )
    factory_b, _, trunk_b = _make_real_slow_factory(
        tmp_path / "transient",
        bare_b,
        seed_b,
        issues=[{"number": 833, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", fail_twice_script, str(counter)],
        config_extra={"slow_step": [sys.executable, "-c", "print('PASS step')", "{unit}"]},
    )
    trunk_b.set_green(base_b)
    _, h1b = _branch_commit(
        bare_b,
        tmp_path / "transient",
        "docs/transient",
        base_b,
        {"docs/notes.md": "# Flake\n"},
        "docs: flake",
    )
    c1b, _ = _land_direct(
        factory_b,
        trunk_b,
        branch="docs/transient",
        head=h1b,
        issues=[833],
        units=[],
        title="Flake",
    )
    _step_until(
        factory_b,
        lambda: (factory_b.store.read()["lane"].get("slow") or {}).get("state") == "unrepairable",
    )
    assert trunk_b.green() == base_b
    assert (factory_b.changes.get(c1b) or {}).get("state") == "landed"
    assert len(factory_b.changes.all_changes()) == 1
    assert factory_b.store.read()["events"] == []


def test_poll_world_error_kills_old_handle_before_restarting_slow_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    factory, _, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[{"number": 841, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "-c", "print('PASS')"],
    )
    trunk.set_green(base)
    _, h1 = _branch_commit(
        bare, tmp_path, "docs/kill-check", base, {"docs/notes.md": "# Kill\n"}, "docs: kill"
    )
    _, commit1 = _land_direct(
        factory,
        trunk,
        branch="docs/kill-check",
        head=h1,
        issues=[841],
        units=[],
        title="Kill",
    )

    killed: list[str] = []
    real_kill = factory.world.processes.kill
    real_poll = factory.world.processes.poll

    def tracking_kill(handle: str) -> None:
        killed.append(handle)
        real_kill(handle)

    def failing_poll(handle: str) -> Any:
        if handle in ("stale-running-handle", "stale-search-handle"):
            raise WorldError("handle lost across daemon restart")
        return real_poll(handle)

    monkeypatch.setattr(factory.world.processes, "kill", tracking_kill)
    monkeypatch.setattr(factory.world.processes, "poll", failing_poll)

    # Case 1: running state kills stale handle before clearing slow.
    with factory.store.update("seed stale running handle") as st:
        st["lane"]["slow"] = {
            "state": "running",
            "at": commit1,
            "greenBase": base,
            "batchCommits": [commit1],
            "attempt": 1,
            "handle": "stale-running-handle",
            "logPath": "slow/run-1/final.log",
        }
    lane_step(factory)
    assert "stale-running-handle" in killed

    # Case 2: searching state kills stale handle before restarting the probe.
    with factory.store.update("seed stale search handle") as st:
        st["lane"]["slow"] = {
            "state": "searching",
            "at": commit1,
            "greenBase": base,
            "batchCommits": [commit1],
            "lo": 0,
            "hi": 0,
            "tipVerified": True,
            "checkingGreen": True,
            "probingCommit": base,
            "useSlowStep": False,
            "probesCount": 0,
            "handle": "stale-search-handle",
            "logPath": "slow/run-1/final.log",
        }
    lane_step(factory)
    assert "stale-search-handle" in killed


def test_extract_failing_unit_rejects_dotdot_and_fails_closed_when_units_read_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert extract_failing_unit("botcore-factory-unit: package:../evil") is None
    assert extract_failing_unit("botcore-factory-unit: foo/../bar") is None

    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    slow_log = tmp_path / "units-fail-closed.log"
    factory, _, trunk = _make_real_slow_factory(
        tmp_path,
        bare,
        seed,
        issues=[{"number": 851, "state": "open", "claim": "held"}],
        validate_cmd=[sys.executable, "slow_validate.py", str(slow_log), "full"],
        config_extra={
            # Configured units command fails -> _known_units_at must fail closed (unit=None).
            "units": [sys.executable, "-c", "import sys; sys.exit(1)"],
            "slow_step": [sys.executable, "slow_validate.py", str(slow_log), "step", "{unit}"],
        },
    )
    trunk.set_green(base)
    _, h1 = _branch_commit(
        bare,
        tmp_path,
        "fix/units-broken",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 'SLOW_BUG_EXPORTER';\n"},
        "fix: broken units\n\nFound-by: check logic #851",
    )
    _land_direct(
        factory,
        trunk,
        branch="fix/units-broken",
        head=h1,
        issues=[851],
        units=["package:billing"],
        title="Broken units",
    )
    _step_until(
        factory,
        lambda: (factory.store.read()["lane"].get("slow") or {}).get("state") == "searching",
    )
    slow = factory.store.read()["lane"]["slow"]
    assert slow["unit"] is None
    assert slow["useSlowStep"] is False
