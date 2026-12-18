"""A world read from a software-factory scenario fixture, persisting its writes.

The fixture format is the one in ``docs/features/active/software-factory/scenarios/fixtures``
(``fresh.json`` is every fixture's base). ``split_fixture`` separates what is outside the lane
(GitHub, git, the clock, the machine, plans) from the lane's own state, which the harness seeds
into a ``StateStore``. ``FixtureWorld`` keeps the outside part in one JSON file and rewrites it
after every write, so a sequence of separate CLI processes sees one consistent world.

Claims are converted into claim comments when the world is created, so the plugin reads them
the way it reads GitHub. Nothing here calls GitHub, git, T3 Code or the operating system.
"""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path
from typing import Any, cast

from botcore_factory import records
from botcore_factory.changes import ChangeStore
from botcore_factory.claims import Claim, claim_body
from botcore_factory.fixture_parts import (
    FixtureClock,
    FixtureGit,
    FixtureGitHub,
    FixtureMachine,
    FixturePlans,
    FixtureProcesses,
    FixtureValidationLock,
    FixtureWebhook,
)
from botcore_factory.fixture_trunk import FixtureTrunk
from botcore_factory.state import StateStore
from botcore_factory.trunk_results import ResultStore
from botcore_factory.world import IssueNotFound, World, WorldError

#: Fixture keys the world answers for; the rest of a fixture is the lane's own state.
WORLD_KEYS = frozenset(
    {
        "repository",
        "issues",
        "claims",
        "baseFiles",  # Files the base branch's head holds (Git.file_at), by path.
        "defaultBranch",  # The branch origin's HEAD names (Git.default_branch); main when unset.
        "laneHost",
        "requiredCheckOnMain",
        "now",
        "thisMachine",
        "machineAlias",  # This machine's public alias, when it differs from thisMachine.
        "previousAliases",  # Aliases this machine went by before machineAlias.
        "host",
        "machines",
        "plans",
        "worktrees",
        "originQueueRefs",
        "processes",
        "pullRequests",
        "variables",
        "plansUnreadable",
        "toolchains",
        "nodes",  # Installed Node bin directories by .nvmrc version.
        "nodeToolchains",  # Tool versions found in a Node bin directory, by that directory.
        "slotFiles",  # Files every lane slot checkout holds (.nvmrc).
        "branchSlotFiles",  # A branch's own slot files, over slotFiles, by branch.
        "requiredChecks",
        "outcomes",
        "gatewayEvents",  # Scripted gateway-wait events delivered once per consumer (#3471).
        "gatewayDelivered",  # Consumer-seen gateway event ids in fixture runs.
        "gatewayDriven",  # Event-driven CI wait mode in fixture runs (#3471).
        "gatewayWakeActive",  # Whether the gateway's own coalesced wake is active (#3471).
        "webhookPosts",  # What the lane posted to the foreman's webhook (FixtureWebhook).
        "main",
        "prs",
        "mergeQueue",  # required, and outcomes by branch: what the queue does with each.
        "branchCommits",  # Commits a branch holds behind its worktree's head, by branch.
        "commitMessages",  # A commit's message, by commit (the commit a merge queue built).
        "nextPr",
        "pushed",
        "checkouts",
        "slotOutputs",
        "hostLock",
        "bodyChecks",  # Each body the adapter's body_check was run on: {cwd, body}, in order.
        "handoffInbox",  # Pending remote handoff requests by request_id (refs/factory/inbox/*).
        "handoffStatus",  # Published compact lane status snapshot (refs/factory/handoff/status).
        "handoffEjected",  # Published remote ejection artifacts by branch.
        "trunk",  # Local Trunk bare repo state (epoch, main, green, mirror, standby).
        "units",  # Local Trunk unit declarations (or Software Factory path->units map).
        "sharedPaths",  # Local Trunk shared paths.
        "checks",  # Local Trunk check definitions (fast/slow).
        "results",  # Local Trunk stored check results by (unit, check, digest).
        "headConflicts",  # Conflicting paths by commit head, seeded from fixture changes.
        "slowRuns",  # Local Trunk scripted slow-tier runs by commit.
    }
)
STATE_KEYS = frozenset(
    {
        "lane",
        "cells",
        "queue",
        "held",
        "events",
        "runs",
        "dials",
        "baseline",
        "review",
        "window",
        "experiments",
        "watching",
        "slots",
        "changes",
    }
)
IGNORED_KEYS = frozenset({"$schema", "app", "description", "version"})


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Merge as AFD's fixture loader does: objects recursively, arrays and values replaced."""
    result = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def load_fixture(
    path: Path, base: str | None = None, overrides: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A fixture file merged over its base (relative to the fixture's directory), then overrides."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if base:
        data = deep_merge(json.loads((path.parent / base).read_text(encoding="utf-8")), data)
    return deep_merge(data, overrides or {})


def split_fixture(fixture: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """The world part and the lane-state part of a fixture. Unknown keys are refused."""
    unknown = set(fixture) - WORLD_KEYS - STATE_KEYS - IGNORED_KEYS
    if unknown:
        raise ValueError(f"Fixture keys neither world nor lane state: {', '.join(sorted(unknown))}")
    world = {key: copy.deepcopy(value) for key, value in fixture.items() if key in WORLD_KEYS}
    state = {key: copy.deepcopy(value) for key, value in fixture.items() if key in STATE_KEYS}
    return world, state


def normalize_world(data: dict[str, Any]) -> dict[str, Any]:
    """Turn fixture ``claims`` into claim comments on their issues; idempotent."""
    data = copy.deepcopy(data)
    issues = {issue["number"]: issue for issue in data.get("issues", [])}
    for claim in data.pop("claims", []):
        issue = issues.get(claim["number"])
        if issue is None:
            raise ValueError(f"Claim on #{claim['number']}, which the fixture does not list")
        body = claim_body(Claim(claim["branch"], claim["machine"], claim["leaseUntil"]))
        issue.setdefault("comments", []).append({"body": body, "author": "factory"})
    for issue in data.get("issues", []):
        comments = issue.setdefault("comments", [])
        for field, author in (("question", "factory"), ("ownerReply", "owner")):
            if field in issue:
                comments.append({"body": issue.pop(field), "author": author})
        for index, comment in enumerate(comments, 1):
            comment.setdefault("id", f"{issue['number']}-{index}")
    return data


def open_run(world_path: Path, state_base: Path, fixture: dict[str, Any]) -> tuple[World, object]:
    """Start a scenario run: write its world and seed its lane state from a merged fixture.

    The lane-state part replaces the empty state. A fixture worktree's ``ejectedFor`` (the cause
    the lane ejected that branch for) becomes the ``ejected`` record the lane would have
    written. Returns the world and the run's StateStore.
    """
    from botcore_factory.state import LANE_DEFAULTS, StateStore

    world_part, state_part = split_fixture(fixture)
    raw_changes = list(state_part.pop("changes", []))
    head_conflicts = dict(world_part.get("headConflicts") or {})
    for item in raw_changes:
        if isinstance(item, dict) and item.get("head") and item.get("conflictsWithTip"):
            head_conflicts[str(item["head"])] = list(item["conflictsWithTip"])
    if head_conflicts:
        world_part["headConflicts"] = head_conflicts
    trunk_section = world_part.get("trunk")
    if isinstance(trunk_section, dict) and "history" not in trunk_section:
        history: list[str] = []
        green_sha = trunk_section.get("green")
        if isinstance(green_sha, str) and green_sha:
            history.append(green_sha)
        for item in raw_changes:
            if not isinstance(item, dict):
                continue
            landed = item.get("landed")
            commit = (
                str(landed["commit"])
                if isinstance(landed, dict) and landed.get("commit")
                else str(item["commit"])
                if isinstance(item.get("commit"), str) and item["commit"]
                else ""
            )
            if commit and commit not in history:
                history.append(commit)
        main_sha = trunk_section.get("main")
        if isinstance(main_sha, str) and main_sha and main_sha not in history:
            history.append(main_sha)
        if history:
            trunk_section["history"] = history
    world = FixtureWorld.create(world_path, world_part).world()
    store = StateStore.for_repository(
        world.github.repository(), world.processes, world.clock, base=state_base
    )
    at = world.clock.now().isoformat().replace("+00:00", "Z")
    raw_results = world_part.get("results")
    if isinstance(raw_results, list) and raw_results:
        ResultStore(store.root).seed(raw_results, at=at)
    if raw_changes:
        seeded = ChangeStore(store.root).seed(raw_changes, at=at)
        queue_entries = list(state_part.get("queue") or [])
        queued_branches = {e.get("branch") for e in queue_entries}
        cells_by_branch = {
            c.get("branch"): c for c in state_part.get("cells") or [] if isinstance(c, dict)
        }
        for rec in seeded:
            branch = rec.get("branch")
            cell = cells_by_branch.get(branch)
            if cell is not None and not cell.get("change"):
                cell["change"] = rec["change"]
            if (
                rec.get("state") in ("queued", "validating", "ready")
                and branch not in queued_branches
            ):
                queue_entries.append(
                    {
                        "change": rec["change"],
                        "branch": branch,
                        "head": rec.get("head") or "",
                        "base": rec.get("base"),
                        "attempt": 1,
                        "state": rec["state"],
                        "issues": [i["number"] for i in rec.get("issues") or []],
                        "units": list(rec.get("units") or []),
                        **({"title": rec["title"]} if rec.get("title") else {}),
                    }
                )
                queued_branches.add(branch)
        if queue_entries:
            state_part["queue"] = queue_entries
    with store.update("fixture") as state:
        state.update(state_part)
        state["lane"] = {**LANE_DEFAULTS, **state_part.get("lane", {})}
    cells = {cell["branch"]: cell for cell in state_part.get("cells", [])}
    for worktree in world_part.get("worktrees", {}).values():
        if worktree.get("ejectedFor"):
            branch = worktree["branch"]
            attempt = max(1, cells.get(branch, {}).get("ejections", 1))
            run_id = state_part.get("lane", {}).get("runId")
            store.append_record(
                records.make(
                    "ejected",
                    at,
                    run_id,
                    branch=branch,
                    attempt=attempt,
                    cause=worktree["ejectedFor"],
                )
            )
    if state_part.get("lane", {}).get("running"):
        _seed_running_lane(world_path, store)
    return world, store


#: The pid a fixture's running lane has: alive in the fixture world, holding the host lock.
FIXTURE_LANE_PID = 4_000_000


def _seed_running_lane(world_path: Path, store: StateStore) -> None:
    """A fixture that says the lane runs gets a live lane process holding the host lock."""
    fixture = FixtureWorld(world_path)
    processes = fixture.data.setdefault("processes", {})
    processes.setdefault("alive", []).append(FIXTURE_LANE_PID)
    processes.setdefault("startTimes", {})[str(FIXTURE_LANE_PID)] = float(FIXTURE_LANE_PID)
    fixture.save()
    lock = store.root.parent / "lane.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    repository = fixture.data.get("repository") or "example-org/example-repo"
    lock.write_text(
        json.dumps(
            {
                "pid": FIXTURE_LANE_PID,
                "startedAt": float(FIXTURE_LANE_PID),
                "repository": repository,
                "fixture": True,
            }
        ),
        encoding="utf-8",
    )
    with store.update("fixture lane") as state:
        state["lane"]["pid"] = FIXTURE_LANE_PID


class FixtureWorld:
    """The world of one scenario run, stored in ``path``."""

    def __init__(self, path: Path) -> None:
        self.path = path
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise WorldError(f"Cannot read the fixture world {path}: {exc}") from exc

    @classmethod
    def create(cls, path: Path, world: dict[str, Any]) -> FixtureWorld:
        """Write a world from a fixture's world part and open it."""
        path.parent.mkdir(parents=True, exist_ok=True)
        _write(path, normalize_world(world))
        return cls(path)

    def save(self) -> None:
        _write(self.path, self.data)

    def world(self) -> World:
        return World(
            github=FixtureGitHub(self),
            git=FixtureGit(self),
            clock=FixtureClock(self),
            machine=FixtureMachine(self),
            plans=FixturePlans(self),
            processes=FixtureProcesses(self),
            validation_lock=FixtureValidationLock(self),
            webhook=FixtureWebhook(self),
            trunk=FixtureTrunk(self) if isinstance(self.data.get("trunk"), dict) else None,
        )

    def issue_data(self, number: int) -> dict[str, Any]:
        for issue in self.data.get("issues", []):
            if issue["number"] == number:
                return cast("dict[str, Any]", issue)
        raise IssueNotFound(number, f"Issue #{number} not found")

    def this_machine(self) -> dict[str, Any]:
        machine_id = self.data.get("thisMachine") or "workstation"
        # Its record is under its name, or under its alias once a probe moved it.
        names = (
            machine_id,
            self.data.get("machineAlias") or machine_id,
            *self.data.get("previousAliases", []),
        )
        for name in names:
            for record in self.data.get("machines", []):
                if record.get("id") == name:
                    return cast("dict[str, Any]", record)
        return {"id": machine_id}


def _write(path: Path, data: dict[str, Any]) -> None:
    temporary = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(temporary, path)
