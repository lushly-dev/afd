"""Fixture-backed ``world.Trunk`` for Local Trunk scenarios and unit tests."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from botcore_factory.world import CandidateOutcome, CasOutcome, MergeOutcome, WorldError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld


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
        self._trunk()["main"] = new_sha
        self.store.save()
        return CasOutcome(True, current=new_sha)
