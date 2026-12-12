"""Tests for Local Trunk T1 Job 02: unit declarations, input digests, ResultStore,
digest-keyed unit checks, base-only declaration enforcement, tree checks, and check-plan.

Every real-git test builds a throwaway bare repository in ``tmp_path`` with invented data only.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from pathlib import Path

import pytest
from conftest import REPO_ROOT, Run
from pydantic import ValidationError

from botcore_factory import trunk_commands
from botcore_factory.adapter import FactoryConfig, TreeCheck, UnitCheck
from botcore_factory.changes import ChangeSubmission
from botcore_factory.fixture_world import load_fixture
from botcore_factory.lane import step as lane_step
from botcore_factory.real_run import make_runner
from botcore_factory.real_world import OsProcesses, real_world
from botcore_factory.runtime import Factory
from botcore_factory.trunk_git import BareTrunk, land_candidate
from botcore_factory.trunk_results import ResultStore
from botcore_factory.trunk_units import (
    CandidateContext,
    UnitDeclarationError,
    affected_units,
    compute_unit_digests,
    parse_unit_declarations,
    plan_candidate_units,
    read_base_units,
)

LOCAL_TRUNK_FIXTURES = REPO_ROOT / "docs/features/active/local-trunk/scenarios/fixtures"

_UNITS_SCRIPT = """\
import json
import pathlib
import sys

root = pathlib.Path(__file__).resolve().parent
data = json.loads((root / "units.json").read_text(encoding="utf-8"))
print(json.dumps(data))
"""

_CHECK_SCRIPT = """\
import pathlib
import sys

unit = sys.argv[1]
log_file = pathlib.Path(sys.argv[2])
with log_file.open("a", encoding="utf-8") as handle:
    handle.write(unit + "\\n")

root = pathlib.Path.cwd()
if unit == "package:exporter":
    text = (root / "packages/exporter/src/rows.ts").read_text(encoding="utf-8")
    if "BUG" in text:
        print("FAIL exports empty rows: expected 0 rows, received 1")
        sys.exit(1)
print(f"PASS {unit}")
"""

_TREE_CHECK_SCRIPT = """\
import pathlib
import sys

root = pathlib.Path.cwd()
marker = root / "BROKEN_TREE.txt"
if marker.exists():
    print("FAIL tree check: BROKEN_TREE.txt must not exist")
    sys.exit(1)
print("PASS tree")
"""


def _clean_git_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)


def _setup_toy_trunk(tmp_path: Path) -> tuple[Path, Path, str]:
    """Create a bare trunk repo with units.json, units.py, packages, and shared files."""
    bare = tmp_path / "trunk.git"
    seed = tmp_path / "seed"
    seed.mkdir()
    run = make_runner(str(tmp_path))
    run(["git", "init", "--bare", "--initial-branch=main", str(bare)])
    run(["git", "init", "--initial-branch=main", str(seed)])
    srun = make_runner(str(seed))
    srun(["git", "config", "user.name", "Owner Name"])
    srun(["git", "config", "user.email", "owner@example.test"])
    srun(["git", "remote", "add", "origin", str(bare)])

    units_json = {
        "units": [
            {
                "unit": "package:parser",
                "paths": ["packages/parser/**"],
                "dependsOn": [],
            },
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
            {
                "unit": "package:billing",
                "paths": ["packages/billing/**"],
                "dependsOn": [],
            },
        ]
    }
    files = {
        "units.json": json.dumps(units_json, indent=2) + "\n",
        "units.py": _UNITS_SCRIPT,
        "check_unit.py": _CHECK_SCRIPT,
        "check_tree.py": _TREE_CHECK_SCRIPT,
        "pnpm-lock.yaml": "lockfileVersion: 9.0\n",
        "docs/readme.md": "# Toy Repo\n",
        "scripts/check-links.mjs": "// links\n",
        "packages/parser/src/read.ts": "export const read = () => 'ok';\n",
        "packages/exporter/src/rows.ts": "export const rows = () => [];\n",
        "apps/web/src/index.ts": "export const app = () => 'web';\n",
        "packages/billing/src/invoice.ts": "export const invoice = () => 1;\n",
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
    *,
    push: bool = True,
) -> tuple[Path, str]:
    wt = tmp_path / f"wt-{name}"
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
    if push:
        wrun(["git", "push", "origin", f"{head}:refs/factory/queue/{name}"])
    return wt, head


def _make_real_trunk_factory(
    tmp_path: Path,
    bare: Path,
    seed: Path,
    *,
    check_log: Path,
    tree_checks: list[TreeCheck] = (),
    tree_budget: float = 15.0,
) -> Factory:
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo=str(bare),
        trunk_owner_emails=["owner@example.test"],
        units=[sys.executable, "units.py"],
        shared_paths=["pnpm-lock.yaml"],
        checks=[
            UnitCheck(
                name="unit",
                run=[sys.executable, "check_unit.py", "{unit}", str(check_log)],
            )
        ],
        tree_checks=list(tree_checks),
        tree_check_budget_seconds=tree_budget,
    )
    world = real_world(seed, config=cfg)
    # Stub GitHub.repository() and queue-ref cleanup locally without calling gh/gateway.
    object.__setattr__(
        world.github,
        "repository",
        lambda: "example-org/toy-repo",
    )
    brun = make_runner(str(bare))

    def _delete_bare_queue_ref(branch: str, head: str) -> None:
        brun(
            [
                "git",
                "--git-dir",
                str(bare),
                "update-ref",
                "-d",
                f"refs/factory/queue/{branch}",
                head,
            ]
        )

    object.__setattr__(world.git, "delete_queue_ref", _delete_bare_queue_ref)
    return Factory(world, cfg, seed, state_base=tmp_path / "state")


def test_adapter_validates_unit_and_tree_checks() -> None:
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo="/tmp/trunk.git",
        checks=[UnitCheck(name="unit", run=["pytest", "{unit}"])],
        tree_checks=[TreeCheck(name="links", run=["node", "scripts/check-links.mjs"])],
        tree_check_budget_seconds=12.5,
    )
    assert cfg.checks[0].name == "unit"
    assert cfg.tree_checks[0].name == "links"
    assert cfg.tree_check_budget_seconds == 12.5

    with pytest.raises(ValidationError, match="checks names must be unique"):
        FactoryConfig(
            checks=[
                UnitCheck(name="unit", run=["a"]),
                UnitCheck(name="unit", run=["b"]),
            ]
        )
    with pytest.raises(ValidationError, match="tree_checks names must be unique"):
        FactoryConfig(
            tree_checks=[
                TreeCheck(name="links", run=["a"]),
                TreeCheck(name="links", run=["b"]),
            ]
        )
    with pytest.raises(ValidationError):
        FactoryConfig(tree_check_budget_seconds=0)


def test_parse_unit_declarations_validates_graph_and_detects_cycles() -> None:
    graph = parse_unit_declarations(
        [
            {"unit": "package:web", "paths": ["apps/web/**"], "dependsOn": ["package:exporter"]},
            {
                "unit": "package:exporter",
                "paths": ["packages/exporter/**"],
                "dependsOn": ["package:parser"],
            },
            {"unit": "package:parser", "paths": ["packages/parser/**"], "dependsOn": []},
            {"unit": "package:billing", "paths": ["packages/billing/**"], "dependsOn": []},
        ]
    )
    assert graph.names == [
        "package:billing",
        "package:parser",
        "package:exporter",
        "package:web",
    ]

    with pytest.raises(UnitDeclarationError, match="cycle"):
        parse_unit_declarations(
            [
                {"unit": "a", "paths": ["a/**"], "dependsOn": ["b"]},
                {"unit": "b", "paths": ["b/**"], "dependsOn": ["a"]},
            ]
        )
    with pytest.raises(UnitDeclarationError, match="unknown unit"):
        parse_unit_declarations([{"unit": "a", "paths": ["a/**"], "dependsOn": ["missing"]}])
    with pytest.raises(UnitDeclarationError, match="Duplicate"):
        parse_unit_declarations(
            [
                {"unit": "a", "paths": ["a/**"]},
                {"unit": "a", "paths": ["b/**"]},
            ]
        )
    with pytest.raises(UnitDeclarationError, match="escape"):
        parse_unit_declarations([{"unit": "a", "paths": ["../outside/**"]}])


def test_result_store_enforces_t1_change_isolation_and_reuse(tmp_path: Path) -> None:
    store = ResultStore(tmp_path)
    at = "2030-03-04T10:00:00Z"
    store.put(
        "unit",
        "sha256:aaa",
        unit="package:billing",
        result="passed",
        change_id="c-1",
        at=at,
        log_path="attempts/b-1.log",
    )
    # Same change reuses its own stored result (repairs & moves of main).
    hit = store.get("unit", "sha256:aaa", change_id="c-1")
    assert hit is not None
    assert hit.result == "passed"
    assert hit.log_path == "attempts/b-1.log"

    # A different change does NOT reuse c-1's result in T1.
    assert store.get("unit", "sha256:aaa", change_id="c-2") is None
    assert store.get("unit", "sha256:aaa", change_id=None) is None

    # Unscoped seeded fixture results are visible when no change-specific row overrides them.
    store.seed(
        [
            {
                "unit": "package:billing",
                "check": "unit",
                "digest": "d-billing-9061",
                "result": "passed",
            }
        ],
        at=at,
    )
    seeded = store.get("unit", "d-billing-9061", change_id="c-9")
    assert seeded is not None and seeded.result == "passed"


def test_digests_change_on_input_dependency_shared_and_command_and_stay_stable_otherwise(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_toy_trunk(tmp_path)
    trunk = BareTrunk(bare)
    processes = OsProcesses()
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo=str(bare),
        units=[sys.executable, "units.py"],
        shared_paths=["pnpm-lock.yaml"],
    )
    graph = read_base_units(trunk, processes, cfg, base)
    check_v1 = [UnitCheck(name="unit", run=["pytest", "-k", "{unit}"])]
    check_v2 = [UnitCheck(name="unit", run=["pytest", "-v", "-k", "{unit}"])]

    base_digests = compute_unit_digests(trunk, graph, check_v1, base)
    assert len(base_digests) == 4
    # Calling again on the same commit produces identical digests.
    assert compute_unit_digests(trunk, graph, check_v1, base) == base_digests

    # 1. Changing an unrelated file (docs/readme.md) changes NO unit digest.
    _, docs_head = _branch_commit(
        bare, tmp_path, "docs", base, {"docs/readme.md": "# Updated\n"}, "docs: update readme"
    )
    docs_digests = compute_unit_digests(trunk, graph, check_v1, docs_head)
    assert docs_digests == base_digests
    assert affected_units(graph, base_digests, docs_digests) == []

    # 2. Changing an input path of package:exporter changes exporter AND its dependent web,
    #    leaving parser and billing unchanged.
    _, exp_head = _branch_commit(
        bare,
        tmp_path,
        "exporter",
        base,
        {"packages/exporter/src/rows.ts": "export const rows = () => ['x'];\n"},
        "feat: change exporter",
    )
    exp_digests = compute_unit_digests(trunk, graph, check_v1, exp_head)
    assert exp_digests[("package:parser", "unit")] == base_digests[("package:parser", "unit")]
    assert exp_digests[("package:billing", "unit")] == base_digests[("package:billing", "unit")]
    assert exp_digests[("package:exporter", "unit")] != base_digests[("package:exporter", "unit")]
    assert exp_digests[("package:web", "unit")] != base_digests[("package:web", "unit")]
    assert affected_units(graph, base_digests, exp_digests) == [
        "package:exporter",
        "package:web",
    ]

    # 3. Changing a dependency (package:parser) transitively changes parser, exporter, and web,
    #    leaving billing unchanged.
    _, parser_head = _branch_commit(
        bare,
        tmp_path,
        "parser",
        base,
        {"packages/parser/src/read.ts": "export const read = () => 'v2';\n"},
        "feat: change parser",
    )
    parser_digests = compute_unit_digests(trunk, graph, check_v1, parser_head)
    assert affected_units(graph, base_digests, parser_digests) == [
        "package:parser",
        "package:exporter",
        "package:web",
    ]
    assert parser_digests[("package:billing", "unit")] == base_digests[("package:billing", "unit")]

    # 4. Changing a whole-workspace shared path changes EVERY unit's digest.
    _, lock_head = _branch_commit(
        bare,
        tmp_path,
        "lock",
        base,
        {"pnpm-lock.yaml": "lockfileVersion: 9.1\n"},
        "chore: bump lockfile",
    )
    lock_digests = compute_unit_digests(trunk, graph, check_v1, lock_head)
    assert set(affected_units(graph, base_digests, lock_digests)) == set(graph.names)

    # 5. Changing the check's command changes every unit's digest even on the exact same commit.
    cmd_digests = compute_unit_digests(trunk, graph, check_v2, base)
    for key in base_digests:
        assert cmd_digests[key] != base_digests[key]

    # 6. Interior glob paths (scripts/check-*.mjs) and missing/added paths change the digest too.
    glob_graph = parse_unit_declarations(
        [
            {
                "unit": "tools:scripts",
                "paths": ["scripts/check-*.mjs", "scripts/optional-missing.mjs"],
                "dependsOn": [],
            }
        ]
    )
    glob_base = compute_unit_digests(trunk, glob_graph, check_v1, base)
    _, glob_edit = _branch_commit(
        bare,
        tmp_path,
        "glob-edit",
        base,
        {"scripts/check-links.mjs": "// links v2\n"},
        "chore: edit check-links",
    )
    assert compute_unit_digests(trunk, glob_graph, check_v1, glob_edit) != glob_base
    _, missing_added = _branch_commit(
        bare,
        tmp_path,
        "missing-added",
        base,
        {"scripts/optional-missing.mjs": "// created\n"},
        "chore: add optional file",
    )
    assert compute_unit_digests(trunk, glob_graph, check_v1, missing_added) != glob_base


def test_change_editing_units_declaration_is_still_checked_against_base(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    factory = _make_real_trunk_factory(tmp_path, bare, seed, check_log=check_log)

    # Branch tries to narrow its own inputs by removing exporter/web from units.json and units.py
    # while introducing a bug in packages/exporter/src/rows.ts.
    tampered_units = {
        "units": [{"unit": "package:billing", "paths": ["packages/billing/**"], "dependsOn": []}]
    }
    _, head = _branch_commit(
        bare,
        tmp_path,
        "tamper",
        base,
        {
            "units.json": json.dumps(tampered_units) + "\n",
            "units.py": "print('[]')\n",
            "packages/exporter/src/rows.ts": "export const rows = () => ['BUG'];\n",
        },
        "feat: narrow units and break exporter",
    )
    assert factory.world.trunk is not None
    plan = plan_candidate_units(
        factory.world.trunk,
        factory.world.processes,
        factory.config,
        CandidateContext(tip=base, candidate_ref=head),
    )
    # Must read base's declaration, NOT the branch's tampered units.json / units.py!
    assert list(plan.affected) == ["package:exporter", "package:web"]

    # Running the lane ejects with check-failed on package:exporter and leaves main alone.
    with factory.store.update("queue tamper") as state:
        state["cells"].append(
            {
                "branch": "tamper",
                "issues": [10],
                "plan": "plan-a",
                "route": "opus/high",
                "state": "queued",
                "ejections": 0,
            }
        )
        state["queue"].append(
            {
                "branch": "tamper",
                "head": head,
                "attempt": 1,
                "state": "queued",
                "issues": [10],
            }
        )
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> runs base's unit checks -> ejects on package:exporter

    assert factory.world.trunk.tip() == base
    ran_units = check_log.read_text(encoding="utf-8").splitlines()
    assert ran_units == ["package:exporter", "package:web"]
    state = factory.store.read()
    assert state["queue"] == []
    ejected_events = [e for e in state["events"] if e.get("type") == "ejected"]
    assert len(ejected_events) == 1
    assert ejected_events[0]["reason"] == "check-failed"
    assert ejected_events[0]["unit"] == "package:exporter"
    assert "exports empty rows" in ejected_events[0]["detail"]
    assert "attempts/" in ejected_events[0]["logPath"]


def test_real_trunk_repair_reuses_unchanged_unit_and_isolates_across_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    factory = _make_real_trunk_factory(tmp_path, bare, seed, check_log=check_log)
    assert factory.world.trunk is not None

    # Attempt 1 touches billing (passes) and exporter (fails with BUG, also affects web).
    wt, head1 = _branch_commit(
        bare,
        tmp_path,
        "fix-export",
        base,
        {
            "packages/billing/src/invoice.ts": "export const invoice = () => 2;\n",
            "packages/exporter/src/rows.ts": "export const rows = () => ['BUG'];\n",
        },
        "feat: billing and exporter",
    )
    with factory.store.update("queue attempt 1") as state:
        state["cells"].append(
            {
                "branch": "fix-export",
                "issues": [21],
                "plan": "plan-a",
                "route": "opus/high",
                "state": "queued",
                "ejections": 0,
            }
        )
        state["queue"].append(
            {
                "branch": "fix-export",
                "head": head1,
                "attempt": 1,
                "state": "queued",
                "issues": [21],
            }
        )
    lane_step(factory)
    lane_step(factory)
    assert factory.world.trunk.tip() == base
    assert check_log.read_text(encoding="utf-8").splitlines() == [
        "package:billing",
        "package:exporter",
        "package:web",
    ]
    rec1 = factory.changes.find_by_branch("fix-export")[0]
    assert rec1["state"] == "ejected"
    change_id = rec1["change"]
    assert [(e["unit"], e["result"], e["reused"]) for e in rec1["evidence"]] == [
        ("package:billing", "passed", False),
        ("package:exporter", "failed", False),
        ("package:web", "passed", False),
    ]

    # Repair ONLY exporter (billing unchanged), push, and re-queue under the same change.
    check_log.write_text("", encoding="utf-8")
    wrun = make_runner(str(wt))
    (wt / "packages/exporter/src/rows.ts").write_text(
        "export const rows = () => ['fixed'];\n", encoding="utf-8"
    )
    wrun(["git", "add", "packages/exporter/src/rows.ts"])
    wrun(["git", "commit", "-m", "feat: repair exporter"])
    head2 = wrun(["git", "rev-parse", "HEAD"]).strip()
    wrun(["git", "push", "origin", f"{head2}:refs/factory/queue/fix-export"])

    with factory.store.update("queue attempt 2") as state:
        state["queue"].append(
            {
                "branch": "fix-export",
                "change": change_id,
                "head": head2,
                "attempt": 2,
                "state": "queued",
                "issues": [21],
            }
        )
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> reuses billing, re-runs exporter & web -> ready
    lane_step(factory)  # ready -> CAS lands on main

    # Billing was NOT re-run; only exporter and web ran!
    assert check_log.read_text(encoding="utf-8").splitlines() == [
        "package:exporter",
        "package:web",
    ]
    landed = factory.changes.get(change_id)
    assert landed is not None and landed["state"] == "landed"
    assert len(landed["ejections"]) == 1
    assert [(e["unit"], e["result"], e["reused"]) for e in landed["evidence"]] == [
        ("package:billing", "passed", True),
        ("package:exporter", "passed", False),
        ("package:web", "passed", False),
    ]
    assert factory.world.trunk.tip() == landed["landed"]["commit"]

    # T1 cross-change isolation: a DIFFERENT change touching billing (producing the exact same
    # digest as a prior change) must NOT reuse the other change's stored result.
    tip_after = factory.world.trunk.tip()
    _, head_other_1 = _branch_commit(
        bare,
        tmp_path,
        "other-billing-1",
        tip_after,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 7;\n"},
        "feat: billing change 1",
    )
    _, head_other_2 = _branch_commit(
        bare,
        tmp_path,
        "other-billing-2",
        tip_after,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 7;\n"},
        "feat: billing change 2",
    )
    check_log.write_text("", encoding="utf-8")
    with factory.store.update("queue other 1") as state:
        state["queue"].append(
            {
                "branch": "other-billing-1",
                "head": head_other_1,
                "attempt": 1,
                "state": "queued",
                "issues": [22],
            }
        )
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> runs billing for c-2 -> ready
    assert check_log.read_text(encoding="utf-8").splitlines() == ["package:billing"]
    # Replace queue with other-billing-2 (different change id c-3, identical billing digest).
    check_log.write_text("", encoding="utf-8")
    with factory.store.update("queue other 2") as state:
        state["queue"] = [
            {
                "branch": "other-billing-2",
                "head": head_other_2,
                "attempt": 1,
                "state": "queued",
                "issues": [23],
            }
        ]
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> must NOT reuse c-2's result; runs billing again!
    assert check_log.read_text(encoding="utf-8").splitlines() == ["package:billing"]
    rec_c3 = factory.changes.find_by_branch("other-billing-2")[0]
    assert rec_c3["evidence"][0]["reused"] is False


def test_real_trunk_main_move_reuses_unrelated_and_rechecks_overlapping_dependency(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    factory = _make_real_trunk_factory(tmp_path, bare, seed, check_log=check_log)
    assert factory.world.trunk is not None

    # Branch A edits exporter; advance to ready on base.
    _, head_a = _branch_commit(
        bare,
        tmp_path,
        "branch-a",
        base,
        {"packages/exporter/src/rows.ts": "export const rows = () => ['a'];\n"},
        "feat: exporter a",
    )
    with factory.store.update("queue a") as state:
        state["queue"].append(
            {"branch": "branch-a", "head": head_a, "attempt": 1, "state": "queued", "issues": [31]}
        )
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> ready (exporter & web passed)
    assert factory.store.read()["queue"][0]["state"] == "ready"
    check_log.write_text("", encoding="utf-8")

    # Move main with an UNRELATED commit touching billing.
    _, head_billing = _branch_commit(
        bare,
        tmp_path,
        "billing-other",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 99;\n"},
        "feat: unrelated billing",
    )
    assert land_candidate(factory.world.trunk, head_billing, change="c-99").landed is True

    # Step ready: CAS loses, rebuilds on new main, digests of exporter/web are unchanged -> lands
    # without re-running any unit check!
    lane_step(factory)
    assert factory.store.read()["queue"] == []
    assert check_log.read_text(encoding="utf-8") == ""
    rec_a = factory.changes.find_by_branch("branch-a")[0]
    assert rec_a["state"] == "landed"

    # Now branch B edits exporter; advance to ready, then move main in parser (dependency!).
    tip2 = factory.world.trunk.tip()
    _, head_b = _branch_commit(
        bare,
        tmp_path,
        "branch-b",
        tip2,
        {"packages/exporter/src/rows.ts": "export const rows = () => ['b'];\n"},
        "feat: exporter b",
    )
    with factory.store.update("queue b") as state:
        state["queue"].append(
            {"branch": "branch-b", "head": head_b, "attempt": 1, "state": "queued", "issues": [32]}
        )
    lane_step(factory)  # queued -> validating
    lane_step(factory)  # validating -> ready
    check_log.write_text("", encoding="utf-8")

    _, head_parser = _branch_commit(
        bare,
        tmp_path,
        "parser-other",
        tip2,
        {"packages/parser/src/read.ts": "export const read = () => 'parser-v2';\n"},
        "feat: parser move",
    )
    moved_parser = land_candidate(factory.world.trunk, head_parser, change="c-100")
    assert moved_parser.landed is True

    # Step ready: CAS loses, rebuilds on parser move -> exporter & web digests CHANGED ->
    # must NOT land yet, returns to validating instead!
    lane_step(factory)
    assert factory.world.trunk.tip() == moved_parser.commit
    assert factory.store.read()["queue"][0]["state"] == "validating"

    # Next two steps re-run exporter & web on the new digests, then land!
    lane_step(factory)
    assert check_log.read_text(encoding="utf-8").splitlines() == [
        "package:exporter",
        "package:web",
    ]
    lane_step(factory)
    assert factory.changes.find_by_branch("branch-b")[0]["state"] == "landed"


def test_docs_only_change_lands_on_merge_and_tree_checks_and_tree_check_failures_eject(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    tree_check = TreeCheck(name="tree-lint", run=[sys.executable, "check_tree.py"])
    factory = _make_real_trunk_factory(
        tmp_path, bare, seed, check_log=check_log, tree_checks=[tree_check]
    )
    assert factory.world.trunk is not None

    # 1. Docs-only change affects zero units and lands on merge + tree check.
    _, docs_head = _branch_commit(
        bare, tmp_path, "docs-only", base, {"docs/readme.md": "# Clean docs\n"}, "docs: clean"
    )
    with factory.store.update("queue docs") as state:
        state["queue"].append(
            {
                "branch": "docs-only",
                "head": docs_head,
                "attempt": 1,
                "state": "queued",
                "issues": [],
            }
        )
    lane_step(factory)
    lane_step(factory)
    lane_step(factory)
    assert not check_log.exists()  # Zero unit checks ran.
    docs_rec = factory.changes.find_by_branch("docs-only")[0]
    assert docs_rec["state"] == "landed"
    assert any(e["unit"] == "tree" and e["result"] == "passed" for e in docs_rec["evidence"])

    # 2. A change that breaks the tree check is ejected with check-failed and main does not move.
    tip_before = factory.world.trunk.tip()
    _, bad_tree_head = _branch_commit(
        bare,
        tmp_path,
        "bad-tree",
        tip_before,
        {"BROKEN_TREE.txt": "boom\n"},
        "docs: trigger tree check",
    )
    with factory.store.update("queue bad-tree") as state:
        state["queue"].append(
            {
                "branch": "bad-tree",
                "head": bad_tree_head,
                "attempt": 1,
                "state": "queued",
                "issues": [],
            }
        )
    lane_step(factory)
    lane_step(factory)
    lane_step(factory)
    assert factory.world.trunk.tip() == tip_before
    bad_rec = factory.changes.find_by_branch("bad-tree")[0]
    assert bad_rec["state"] == "ejected"
    assert bad_rec["ejections"][0]["cause"] == "check-failed"
    assert bad_rec["ejections"][0]["unit"] == "tree:tree-lint"
    assert "attempts/" in bad_rec["ejections"][0]["log"]


def test_tree_check_exceeding_budget_pauses_lane_without_moving_main(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    slow_tree = TreeCheck(
        name="slow-tree",
        run=[sys.executable, "-c", "import time; time.sleep(1.5)"],
    )
    factory = _make_real_trunk_factory(
        tmp_path, bare, seed, check_log=check_log, tree_checks=[slow_tree], tree_budget=0.2
    )
    assert factory.world.trunk is not None

    _, docs_head = _branch_commit(
        bare, tmp_path, "docs-budget", base, {"docs/readme.md": "# Slow\n"}, "docs: slow tree"
    )
    with factory.store.update("queue docs-budget") as state:
        state["queue"].append(
            {
                "branch": "docs-budget",
                "head": docs_head,
                "attempt": 1,
                "state": "queued",
                "issues": [],
            }
        )
    lane_step(factory)
    lane_step(factory)
    lane_step(factory)
    assert factory.world.trunk.tip() == base
    state = factory.store.read()
    assert state["lane"]["paused"] is True
    assert "time budget" in (state["lane"].get("pauseReason") or "")
    assert "slow tier" in (state["lane"].get("pauseReason") or "")


async def test_check_plan_and_enqueue_units_failure_suggestions(
    tmp_path: Path, example_repo: Path
) -> None:
    # repair.json: check-plan reports reused billing and toRun exporter/web, empty for docs-only.
    repair_data = load_fixture(LOCAL_TRUNK_FIXTURES / "repair.json", "trunk.json")
    run = Run(tmp_path / "repair", repair_data, example_repo)
    plan = await run.call("check_plan", worktree="wt/invoice-export")
    assert plan.success, plan.error
    assert plan.data["units"] == [
        {"unit": "package:billing", "result": "passed"},
        {"unit": "package:exporter", "result": "unknown"},
        {"unit": "package:web", "result": "unknown"},
    ]
    assert plan.data["reused"] == ["package:billing"]
    assert plan.data["toRun"] == ["package:exporter", "package:web"]

    docs_plan = await run.call("check_plan", worktree="wt/docs-only")
    assert docs_plan.success, docs_plan.error
    assert docs_plan.data["units"] == []
    assert docs_plan.data["toRun"] == []

    # Invalid units declaration returns UNITS_FAILED with a non-empty suggestion on both commands.
    bad_data = load_fixture(
        LOCAL_TRUNK_FIXTURES / "failing.json",
        "trunk.json",
        {
            "units": [
                {"unit": "a", "paths": ["a/**"], "dependsOn": ["b"]},
                {"unit": "b", "paths": ["b/**"], "dependsOn": ["a"]},
            ]
        },
    )
    bad_run = Run(tmp_path / "bad-units", bad_data, example_repo)
    cp_err = await bad_run.call("check_plan", worktree="wt/export-empty")
    assert cp_err.success is False
    assert cp_err.error.code == "UNITS_FAILED"
    assert cp_err.error.suggestion

    enq_err = await bad_run.call("lane_enqueue", worktree="wt/export-empty", title="Test")
    assert enq_err.success is False
    assert enq_err.error.code == "UNITS_FAILED"
    assert enq_err.error.suggestion


def test_read_base_units_serializes_concurrent_slot_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base_a = _setup_toy_trunk(tmp_path)
    slow_units = (
        "import json, pathlib, time\n"
        "time.sleep(0.08)\n"
        "root = pathlib.Path(__file__).resolve().parent\n"
        "print(json.dumps(json.loads((root / 'units.json').read_text(encoding='utf-8'))))\n"
    )
    _, head_a = _branch_commit(
        bare,
        tmp_path,
        "base-a",
        base_a,
        {
            "units.py": slow_units,
            "units.json": json.dumps(
                {"units": [{"unit": "package:alpha", "paths": ["packages/parser/**"]}]}
            ),
        },
        "chore: alpha units",
    )
    trunk = BareTrunk(bare)
    commit_a = land_candidate(trunk, head_a, change="c-1").commit
    _, head_b = _branch_commit(
        bare,
        tmp_path,
        "base-b",
        commit_a,
        {
            "units.json": json.dumps(
                {"units": [{"unit": "package:beta", "paths": ["packages/billing/**"]}]}
            ),
        },
        "chore: beta units",
    )
    commit_b = land_candidate(trunk, head_b, change="c-2").commit

    cfg = FactoryConfig(landing="trunk", trunk_repo=str(bare), units=[sys.executable, "units.py"])
    processes = OsProcesses()
    results: dict[int, list[str]] = {}
    errors: list[BaseException] = []
    barrier = threading.Barrier(4)

    def worker(idx: int, commit: str) -> None:
        try:
            barrier.wait(timeout=10)
            graph = read_base_units(trunk, processes, cfg, commit)
            results[idx] = graph.names
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    targets = [commit_a, commit_b, commit_a, commit_b]
    threads_list = [
        threading.Thread(target=worker, args=(i, commit)) for i, commit in enumerate(targets)
    ]
    for thread in threads_list:
        thread.start()
    for thread in threads_list:
        thread.join(timeout=30)

    assert not errors, errors
    assert results[0] == ["package:alpha"]
    assert results[1] == ["package:beta"]
    assert results[2] == ["package:alpha"]
    assert results[3] == ["package:beta"]


def test_real_trunk_without_checks_does_not_fabricate_passing_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo=str(bare),
        trunk_owner_emails=["owner@example.test"],
        units=[sys.executable, "units.py"],
        checks=[],
    )
    world = real_world(seed, config=cfg)
    object.__setattr__(world.github, "repository", lambda: "example-org/toy-repo")
    factory = Factory(world, cfg, seed, state_base=tmp_path / "state")
    assert factory.world.trunk is not None

    _, head = _branch_commit(
        bare,
        tmp_path,
        "no-checks",
        base,
        {"packages/exporter/src/rows.ts": "export const rows = () => ['x'];\n"},
        "feat: exporter without checks",
    )
    plan = plan_candidate_units(
        factory.world.trunk,
        factory.world.processes,
        factory.config,
        CandidateContext(tip=base, candidate_ref=head),
    )
    assert list(plan.affected) == ["package:exporter", "package:web"]
    assert plan.checks == ()

    with factory.store.update("queue no-checks") as state:
        state["queue"].append(
            {"branch": "no-checks", "head": head, "attempt": 1, "state": "queued", "issues": []}
        )
    lane_step(factory)
    lane_step(factory)
    lane_step(factory)
    rec = factory.changes.find_by_branch("no-checks")[0]
    assert rec["state"] == "landed"
    assert rec["evidence"] == []


def test_unit_check_timeout_ejects_without_pausing_lane(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo=str(bare),
        trunk_owner_emails=["owner@example.test"],
        units=[sys.executable, "units.py"],
        checks=[
            UnitCheck(
                name="unit",
                run=[sys.executable, "-c", "import time; time.sleep(3)"],
                timeout_seconds=1,
            )
        ],
    )
    world = real_world(seed, config=cfg)
    object.__setattr__(world.github, "repository", lambda: "example-org/toy-repo")
    brun = make_runner(str(bare))
    object.__setattr__(
        world.git,
        "delete_queue_ref",
        lambda branch, head: brun(
            [
                "git",
                "--git-dir",
                str(bare),
                "update-ref",
                "-d",
                f"refs/factory/queue/{branch}",
                head,
            ]
        ),
    )
    factory = Factory(world, cfg, seed, state_base=tmp_path / "state")
    assert factory.world.trunk is not None

    _, head = _branch_commit(
        bare,
        tmp_path,
        "hung-test",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 9;\n"},
        "feat: hang unit check",
    )
    with factory.store.update("queue hung") as state:
        state["queue"].append(
            {"branch": "hung-test", "head": head, "attempt": 1, "state": "queued", "issues": []}
        )
    lane_step(factory)
    lane_step(factory)
    assert factory.world.trunk.tip() == base
    state = factory.store.read()
    assert state["lane"]["paused"] is False
    assert state["queue"] == []
    ejected = [e for e in state["events"] if e.get("type") == "ejected"]
    assert len(ejected) == 1
    assert ejected[0]["reason"] == "check-failed"
    assert ejected[0]["unit"] == "package:billing"
    assert "timed out" in ejected[0]["detail"]
    assert "attempts/" in ejected[0]["logPath"]


def test_tree_check_budget_excludes_slot_checkout_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from botcore_factory import trunk_lane

    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    fast_tree = TreeCheck(name="fast-tree", run=[sys.executable, "-c", "print('ok')"])
    factory = _make_real_trunk_factory(
        tmp_path, bare, seed, check_log=check_log, tree_checks=[fast_tree], tree_budget=2.0
    )
    assert factory.world.trunk is not None
    orig_prepare = factory.world.trunk.prepare_slot
    clock = [100.0]

    def fake_monotonic() -> float:
        return clock[0]

    def slow_prepare(slot: str, commit: str) -> str:
        if slot == "tree":
            clock[0] += 5.0
        return orig_prepare(slot, commit)

    monkeypatch.setattr(trunk_lane.time, "monotonic", fake_monotonic)
    monkeypatch.setattr(factory.world.trunk, "prepare_slot", slow_prepare)

    _, docs_head = _branch_commit(
        bare, tmp_path, "docs-slow-slot", base, {"docs/readme.md": "# Fast\n"}, "docs: slow slot"
    )
    with factory.store.update("queue docs-slow-slot") as state:
        state["queue"].append(
            {
                "branch": "docs-slow-slot",
                "head": docs_head,
                "attempt": 1,
                "state": "queued",
                "issues": [],
            }
        )
    lane_step(factory)
    lane_step(factory)
    lane_step(factory)
    assert factory.store.read()["lane"]["paused"] is False
    assert factory.changes.find_by_branch("docs-slow-slot")[0]["state"] == "landed"


def test_step_ready_skips_tree_checks_on_already_landed_crash_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    always_fail_tree = TreeCheck(
        name="flaky-tree", run=[sys.executable, "-c", "import sys; sys.exit(1)"]
    )
    factory = _make_real_trunk_factory(
        tmp_path, bare, seed, check_log=check_log, tree_checks=[always_fail_tree]
    )
    assert factory.world.trunk is not None

    _, docs_head = _branch_commit(
        bare, tmp_path, "crash-docs", base, {"docs/readme.md": "# Crash\n"}, "docs: crash recovery"
    )
    with factory.store.update("queue crash-docs") as state:
        state["queue"].append(
            {
                "branch": "crash-docs",
                "head": docs_head,
                "attempt": 1,
                "state": "queued",
                "issues": [],
            }
        )
    lane_step(factory)
    lane_step(factory)
    candidate = factory.store.read()["queue"][0]["candidate"]
    # Simulate a crash right after CAS moved main to candidate before state.json was persisted.
    brun = make_runner(str(bare))
    brun(["git", "--git-dir", str(bare), "update-ref", "refs/heads/main", candidate, base])

    lane_step(factory)
    rec = factory.changes.find_by_branch("crash-docs")[0]
    assert rec["state"] == "landed"
    assert rec["landed"]["commit"] == candidate


def test_unit_check_failure_preserves_multiline_lines_on_ejected_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    cfg = FactoryConfig(
        landing="trunk",
        trunk_repo=str(bare),
        trunk_owner_emails=["owner@example.test"],
        units=[sys.executable, "units.py"],
        checks=[
            UnitCheck(
                name="unit",
                run=[
                    sys.executable,
                    "-c",
                    "import sys; print('FAIL first broken test'); "
                    "print('FAIL second broken test'); sys.exit(1)",
                ],
            )
        ],
    )
    world = real_world(seed, config=cfg)
    object.__setattr__(world.github, "repository", lambda: "example-org/toy-repo")
    brun = make_runner(str(bare))
    object.__setattr__(
        world.git,
        "delete_queue_ref",
        lambda branch, head: brun(
            [
                "git",
                "--git-dir",
                str(bare),
                "update-ref",
                "-d",
                f"refs/factory/queue/{branch}",
                head,
            ]
        ),
    )
    factory = Factory(world, cfg, seed, state_base=tmp_path / "state")

    _, head = _branch_commit(
        bare,
        tmp_path,
        "multi-fail",
        base,
        {"packages/billing/src/invoice.ts": "export const invoice = () => 5;\n"},
        "feat: two failures",
    )
    with factory.store.update("queue multi-fail") as state:
        state["queue"].append(
            {"branch": "multi-fail", "head": head, "attempt": 1, "state": "queued", "issues": []}
        )
    lane_step(factory)
    lane_step(factory)
    ejected = [e for e in factory.store.read()["events"] if e.get("type") == "ejected"]
    assert len(ejected) == 1
    assert "FAIL first broken test" in ejected[0]["lines"]
    assert "FAIL second broken test" in ejected[0]["lines"]


async def test_check_plan_includes_unit_with_failed_and_unknown_checks_in_to_run(
    tmp_path: Path, example_repo: Path
) -> None:
    data = load_fixture(
        LOCAL_TRUNK_FIXTURES / "repair.json",
        "trunk.json",
        {
            "checks": [
                {"check": "lint", "tier": "fast"},
                {"check": "unit", "tier": "fast"},
            ],
            "results": [
                {
                    "unit": "package:billing",
                    "check": "lint",
                    "digest": "d-billing-lint-9061",
                    "result": "failed",
                }
            ],
        },
    )
    run = Run(tmp_path / "mixed-checks", data, example_repo)
    plan = await run.call("check_plan", worktree="wt/invoice-export")
    assert plan.success, plan.error
    assert {"unit": "package:billing", "result": "failed"} in plan.data["units"]
    assert "package:billing" in plan.data["toRun"]


def test_real_git_check_plan_from_clone_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, seed, base = _setup_toy_trunk(tmp_path)
    check_log = tmp_path / "checks.log"
    factory = _make_real_trunk_factory(tmp_path, bare, seed, check_log=check_log)
    assert factory.world.trunk is not None

    wt, head = _branch_commit(
        bare,
        tmp_path,
        "worktree-plan",
        base,
        {
            "packages/billing/src/invoice.ts": "export const invoice = () => 11;\n",
            "packages/exporter/src/rows.ts": "export const rows = () => ['w'];\n",
        },
        "feat: billing and exporter from clone",
        push=False,
    )
    plan1 = trunk_commands.check_plan(factory, str(wt))
    assert plan1["mergeable"] is True
    assert plan1["tip"] == base
    assert plan1["units"] == [
        {"unit": "package:billing", "result": "unknown"},
        {"unit": "package:exporter", "result": "unknown"},
        {"unit": "package:web", "result": "unknown"},
    ]
    assert plan1["reused"] == []
    assert plan1["toRun"] == ["package:billing", "package:exporter", "package:web"]

    # Record a passing result for package:billing under an active change for this branch.
    merged = factory.world.trunk.check_merge(head, base, worktree=str(wt))
    unit_plan = plan_candidate_units(
        factory.world.trunk,
        factory.world.processes,
        factory.config,
        CandidateContext(tip=base, candidate_ref=merged.head, worktree=str(wt)),
    )
    change = factory.changes.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="worktree-plan",
            state="ejected",
            head=head,
            base=base,
            at="2030-03-04T10:00:00Z",
        )
    )
    factory.results.put(
        "unit",
        unit_plan.candidate_digests[("package:billing", "unit")],
        unit="package:billing",
        result="passed",
        change_id=str(change["change"]),
        at="2030-03-04T10:01:00Z",
    )

    plan2 = trunk_commands.check_plan(factory, str(wt))
    assert plan2["units"] == [
        {"unit": "package:billing", "result": "passed"},
        {"unit": "package:exporter", "result": "unknown"},
        {"unit": "package:web", "result": "unknown"},
    ]
    assert plan2["reused"] == ["package:billing"]
    assert plan2["toRun"] == ["package:exporter", "package:web"]
