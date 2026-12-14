"""Fixture-backed ``world.Trunk`` for Local Trunk scenarios and unit tests."""

from __future__ import annotations

import contextlib
import hashlib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from botcore_factory.adapter import UnitCheck, matches
from botcore_factory.world import CandidateOutcome, CasOutcome, MergeOutcome, WorldError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld
    from botcore_factory.trunk_units import UnitGraph


@dataclass(frozen=True)
class FixtureCheckOutcome:
    """Scripted unit-check outcome for a Local Trunk scenario fixture."""

    passed: bool
    detail: str = ""


@dataclass(frozen=True)
class FixtureSlowOutcome:
    """Scripted slow-tier full-suite outcome for a Local Trunk scenario fixture."""

    passed: bool
    retry_passed: bool = False
    unit: str | None = None
    detail: str = ""
    log_path: str | None = None
    fails_from: str | None = None


def _short_unit(unit: str) -> str:
    return unit.removeprefix("package:")


def _short_sha(sha: str) -> str:
    tail = sha[-4:] if len(sha) >= 4 else sha
    trimmed = tail.lstrip("0")
    return trimmed or "0"


def _sha(seed: str) -> str:
    return hashlib.sha1(seed.encode("utf-8"), usedforsecurity=False).hexdigest()


class FixtureTrunk:
    """``world.Trunk`` backed by ``world.json``'s ``trunk`` section."""

    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def _trunk(self) -> dict[str, Any]:
        trunk = self.store.data.get("trunk")
        if not isinstance(trunk, dict):
            raise WorldError("Fixture has no trunk section")
        return trunk

    def _scripted(self, kind: str, key: str | None = None) -> str | None:
        outcomes = self.store.data.get("outcomes")
        if not isinstance(outcomes, dict):
            return None
        found = outcomes.get(kind)
        if isinstance(found, dict):
            val = found.get(key)
            return str(val) if val is not None else None
        return str(found) if found is not None else None

    def tip(self, ref: str = "refs/heads/main") -> str:
        _ = ref
        return str(self._trunk().get("main") or "0" * 40)

    def green(self) -> str | None:
        val = self._trunk().get("green")
        return str(val) if isinstance(val, str) and val else None

    def set_green(self, commit: str) -> None:
        self._trunk()["green"] = commit
        self.store.save()

    def commits_between(self, base: str | None, tip: str) -> list[str]:
        if base is not None and base == tip:
            return []
        raw_history = self._trunk().get("history")
        history = (
            [str(c) for c in raw_history if isinstance(c, str) and c]
            if isinstance(raw_history, list)
            else []
        )
        if base is None:
            if tip in history:
                return history[: history.index(tip) + 1]
            return [tip] if tip else []
        if base in history and tip in history:
            i_base = history.index(base)
            i_tip = history.index(tip)
            if i_tip >= i_base:
                return history[i_base + 1 : i_tip + 1]
            return []
        return [tip] if tip and tip != base else []

    def _conflicts(self, head: str, base: str, worktree: str | None) -> tuple[str, ...]:
        scripted = self._scripted("trunkMerge", head)
        if scripted is not None:
            if scripted.startswith("fail"):
                raise WorldError(scripted.removeprefix("fail").lstrip(": ") or "merge-tree failed")
            if scripted.startswith("conflict"):
                files = scripted.split(":", 1)[1] if ":" in scripted else ""
                return tuple(dict.fromkeys(f.strip() for f in files.split(",") if f.strip()))
            return ()
        current_tip = self.tip()
        if base != current_tip:
            return ()
        if worktree is not None:
            wt = self.store.data.get("worktrees", {}).get(worktree)
            if isinstance(wt, dict) and wt.get("head") == head and wt.get("conflictsWithTip"):
                return tuple(str(p) for p in wt["conflictsWithTip"])
        head_conflicts = self.store.data.get("headConflicts", {})
        if isinstance(head_conflicts, dict) and head in head_conflicts:
            return tuple(str(p) for p in head_conflicts[head])
        for wt in self.store.data.get("worktrees", {}).values():
            if isinstance(wt, dict) and wt.get("head") == head and wt.get("conflictsWithTip"):
                return tuple(str(p) for p in wt["conflictsWithTip"])
        return ()

    def check_merge(self, head: str, base: str, *, worktree: str | None = None) -> MergeOutcome:
        conflicts = self._conflicts(head, base, worktree)
        if conflicts:
            return MergeOutcome(False, conflicts=conflicts)
        return MergeOutcome(True, head=_sha(f"tree:{head}:{base}"))

    def changed_files(self, worktree: str, base: str) -> list[str]:
        from botcore_factory.fixture_parts import FixtureGit

        return FixtureGit(self.store).changed_files(worktree, base)

    def build_candidate(
        self,
        head: str,
        base: str,
        *,
        change: str,
        issues: Sequence[int] = (),
        sessions: Sequence[str] = (),
        worktree: str | None = None,
    ) -> CandidateOutcome:
        _ = issues, sessions
        scripted = self._scripted("trunkCandidate", head)
        if scripted is not None:
            if scripted.startswith("fail"):
                raise WorldError(scripted.removeprefix("fail").lstrip(": ") or "candidate failed")
            if scripted.startswith("refuse"):
                return CandidateOutcome(
                    False,
                    base=base,
                    refused=scripted.removeprefix("refuse").lstrip(": ") or "FOLD_REFUSED",
                )
        conflicts = self._conflicts(head, base, worktree)
        if conflicts:
            return CandidateOutcome(False, base=base, conflicts=conflicts)
        tree_sha = _sha(f"tree:{head}:{base}")
        commit_sha = _sha(f"commit:{change}:{head}:{base}")
        return CandidateOutcome(True, commit=commit_sha, tree=tree_sha, base=base)

    def build_revert_candidate(
        self,
        target_commit: str,
        base: str,
        *,
        change: str,
        reverts: str,
        reason: str = "",
    ) -> CandidateOutcome:
        _ = reason
        scripted = self._scripted("trunkRevert", target_commit) or self._scripted(
            "trunkRevert", reverts
        )
        if scripted is not None:
            if scripted.startswith("fail"):
                raise WorldError(scripted.removeprefix("fail").lstrip(": ") or "revert failed")
            if scripted.startswith("conflict"):
                files = scripted.split(":", 1)[1] if ":" in scripted else ""
                conflicts = tuple(dict.fromkeys(f.strip() for f in files.split(",") if f.strip()))
                return CandidateOutcome(False, base=base, conflicts=conflicts or ("conflict",))
            if scripted.startswith("refuse"):
                return CandidateOutcome(
                    False,
                    base=base,
                    refused=scripted.removeprefix("refuse").lstrip(": ") or "REVERT_REFUSED",
                )
        if len(base) == 40 and base.isdigit():
            commit_sha = f"{int(base) + 1:040d}"
        else:
            commit_sha = _sha(f"revert:{change}:{target_commit}:{base}")
        tree_sha = _sha(f"revert-tree:{change}:{target_commit}:{base}")
        return CandidateOutcome(True, commit=commit_sha, tree=tree_sha, base=base)

    def compare_and_swap(self, ref: str, new_sha: str, old_sha: str) -> CasOutcome:
        _ = ref
        outcomes = self.store.data.get("outcomes")
        if isinstance(outcomes, dict) and isinstance(outcomes.get("trunkCas"), list):
            queue: list[str] = outcomes["trunkCas"]
            if queue:
                action = str(queue.pop(0))
                if action.startswith("fail"):
                    self.store.save()
                    raise WorldError(
                        action.removeprefix("fail").lstrip(": ") or "update-ref failed"
                    )
                if action.startswith("moved:"):
                    moved_to = action.split(":", 1)[1].strip()
                    self._trunk()["main"] = moved_to
                    self.store.save()
                    return CasOutcome(False, current=moved_to)
                self.store.save()
        current = self.tip()
        if current != old_sha:
            return CasOutcome(False, current=current)
        trunk = self._trunk()
        trunk["main"] = new_sha
        history = trunk.get("history")
        if not isinstance(history, list):
            history = []
            green = trunk.get("green")
            if isinstance(green, str) and green:
                history.append(green)
            if old_sha and old_sha not in history:
                history.append(old_sha)
            trunk["history"] = history
        if not history or history[-1] != new_sha:
            history.append(new_sha)
        self.store.save()
        return CasOutcome(True, current=new_sha)

    def object_id(self, ref: str, path: str, *, worktree: str | None = None) -> str | None:
        _ = worktree
        return _sha(f"oid:{ref}:{path}")

    def list_tree(self, ref: str, *, worktree: str | None = None) -> list[tuple[str, str]]:
        _ = ref, worktree
        return []

    def prepare_slot(self, slot: str, commit: str) -> str:
        slots = self.store.data.setdefault("checkouts", {})
        slots[slot] = {"branch": "", "head": commit}
        self.store.save()
        return f"slots/{slot}"

    @contextlib.contextmanager
    def with_slot(self, slot: str, commit: str) -> Iterator[str]:
        yield self.prepare_slot(slot, commit)

    def fixture_units(self) -> tuple[list[dict[str, Any]], list[str]]:
        """Return ``(units, sharedPaths)`` declared in the fixture's ``world.json``."""
        raw_units = self.store.data.get("units")
        units_list: list[dict[str, Any]] = raw_units if isinstance(raw_units, list) else []
        raw_shared = self.store.data.get("sharedPaths")
        shared_list: list[str] = (
            [str(p) for p in raw_shared] if isinstance(raw_shared, list) else []
        )
        return units_list, shared_list

    def fixture_fast_checks(self) -> list[str]:
        """Fast-tier unit check names declared in ``world.json["checks"]``."""
        raw_checks = self.store.data.get("checks")
        if not isinstance(raw_checks, list):
            return ["unit"]
        found = [
            str(item["check"])
            for item in raw_checks
            if isinstance(item, dict)
            and item.get("tier") == "fast"
            and isinstance(item.get("check"), str)
            and item["check"]
        ]
        return found or ["unit"]

    def _has_attempt_outcome(self, attempt: int, unit: str, check: str) -> bool:
        outcomes = self.store.data.get("outcomes")
        if not isinstance(outcomes, list):
            return False
        return any(
            isinstance(item, dict)
            and int(item.get("attempt", 0)) == attempt
            and item.get("unit") == unit
            and item.get("check") == check
            for item in outcomes
        )

    def fixture_changed_paths(self, branch: str, head: str) -> list[str]:
        """Look up changed paths for ``(branch, head)`` from fixture worktrees."""
        worktrees = self.store.data.get("worktrees", {})
        if isinstance(worktrees, dict):
            for wt in worktrees.values():
                if isinstance(wt, dict) and wt.get("head") == head:
                    return [*wt.get("gatePathsChanged", []), *wt.get("changed", [])]
            for wt in worktrees.values():
                if isinstance(wt, dict) and wt.get("branch") == branch:
                    return [*wt.get("gatePathsChanged", []), *wt.get("changed", [])]
        return []

    def fixture_digests(
        self,
        graph: UnitGraph,
        checks: Sequence[UnitCheck],
        *,
        tip: str,
        head: str,
        changed_paths: Sequence[str],
        attempt: int = 1,
    ) -> tuple[dict[tuple[str, str], str], dict[tuple[str, str], str]]:
        """Compute fixture-format digests (``d-<unit>-<suffix>``) for tip and candidate."""
        tip_suffix = _short_sha(tip)
        head_suffix = _short_sha(head)
        shared_globs = list(graph.shared_paths)
        wide = bool(shared_globs) and any(matches(p, shared_globs) for p in changed_paths)

        affected_set: set[str] = set()
        for spec in graph.units:
            own_globs = [*spec.paths, *spec.shared_paths]
            if (
                wide
                or any(matches(p, own_globs) for p in changed_paths)
                or any(dep in affected_set for dep in spec.depends_on)
            ):
                affected_set.add(spec.unit)

        tip_digests: dict[tuple[str, str], str] = {}
        candidate_digests: dict[tuple[str, str], str] = {}
        for check in checks:
            for spec in graph.units:
                short = _short_unit(spec.unit)
                mid = "" if check.name == "unit" else f"-{check.name}"
                tip_d = f"d-{short}{mid}-{tip_suffix}"
                tip_digests[(spec.unit, check.name)] = tip_d
                if spec.unit in affected_set:
                    cand_d = f"d-{short}{mid}-{head_suffix}"
                    if attempt > 1 and self._has_attempt_outcome(attempt, spec.unit, check.name):
                        cand_d = f"{cand_d}-a{attempt}"
                    candidate_digests[(spec.unit, check.name)] = cand_d
                else:
                    candidate_digests[(spec.unit, check.name)] = tip_d
        return tip_digests, candidate_digests

    def fixture_check_outcome(self, *, attempt: int, unit: str, check: str) -> FixtureCheckOutcome:
        """Look up a scripted unit-check outcome in ``world.json["outcomes"]``."""
        outcomes = self.store.data.get("outcomes")
        if isinstance(outcomes, list):
            for item in outcomes:
                if (
                    isinstance(item, dict)
                    and item.get("unit") == unit
                    and item.get("check") == check
                    and (item.get("attempt") is None or int(item["attempt"]) == attempt)
                ):
                    passed = str(item.get("result", "passed")) == "passed"
                    detail = str(item.get("detail") or "")
                    return FixtureCheckOutcome(passed=passed, detail=detail)
        return FixtureCheckOutcome(passed=True, detail="")

    def has_slow_runs(self) -> bool:
        """Whether the fixture defines ``slowRuns`` for the slow tier."""
        return isinstance(self.store.data.get("slowRuns"), list)

    def fixture_slow_run(self, commit: str) -> FixtureSlowOutcome | None:
        """Look up a scripted slow-tier run for ``commit`` in ``world.json["slowRuns"]``."""
        runs = self.store.data.get("slowRuns")
        if not isinstance(runs, list):
            return None
        for item in runs:
            if isinstance(item, dict) and item.get("at") == commit:
                passed = str(item.get("result", "passed")) == "passed"
                retry_passed = str(item.get("retryResult") or "") == "passed"
                unit_raw = item.get("unit")
                log_raw = item.get("logPath")
                fails_from_raw = item.get("failsFrom")
                return FixtureSlowOutcome(
                    passed=passed,
                    retry_passed=retry_passed,
                    unit=str(unit_raw) if isinstance(unit_raw, str) and unit_raw else None,
                    detail=str(item.get("detail") or ""),
                    log_path=str(log_raw) if isinstance(log_raw, str) and log_raw else None,
                    fails_from=(
                        str(fails_from_raw)
                        if isinstance(fails_from_raw, str) and fails_from_raw
                        else None
                    ),
                )
        return None

    def fixture_green_lag_minutes(self) -> int | float | None:
        """Optional fixture-specified ``trunk.greenLagMinutes`` while lagging behind ``main``."""
        if self.green() == self.tip():
            return None
        val = self._trunk().get("greenLagMinutes")
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return val
        return None
