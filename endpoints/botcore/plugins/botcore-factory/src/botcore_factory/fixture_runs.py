"""Scripted fixture process runs for worktrees and test-change checks."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from botcore_factory.world import Completed, Plan, WorldError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld


class FixturePlans:
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def read(self) -> list[Plan]:
        if self.store.data.get("plansUnreadable"):
            raise WorldError("The fixture's plans are unreadable")
        return [
            Plan(
                raw["id"],
                raw.get("provider", ""),
                float(raw["used"]),
                float(raw["elapsed"]),
                raw.get("resetsAt"),
                raw.get("stale"),
            )
            for raw in self.store.data.get("plans", [])
        ]


def test_changes_run(store: FixtureWorld, args: tuple[str, ...], cwd: str) -> Completed:
    """Answer the adapter's ``test_changes`` command in a fixture world.

    Checks ``outcomes.testChanges[branch]`` (or scalar ``outcomes.testChanges``), then the
    worktree's ``testChanges`` dict/string, then synthesizes ``skip-added`` findings from
    ``testsSkipped`` (the Phase 5 ``guardrails.json`` fixture shape), else returns a clean
    zero-findings report.
    """
    worktrees = store.data.get("worktrees", {})
    base = args[args.index("--base") + 1] if "--base" in args[:-1] else "main-0"
    head = args[args.index("--head") + 1] if "--head" in args[:-1] else "HEAD"
    root = args[args.index("--root") + 1] if "--root" in args[:-1] else cwd
    worktree = worktrees.get(root) or worktrees.get(cwd)
    branch = worktree.get("branch") if worktree else None
    if branch is None and root.startswith("slots/"):
        slot = root.split("/", 1)[1]
        checkout = store.data.get("checkouts", {}).get(slot, {})
        branch = checkout.get("branch") or None
        if branch is None:
            # The trusted review slot holds base, so identify the candidate branch by ``--head``.
            matched = next(
                (
                    item
                    for item in store.data.get("checkouts", {}).values()
                    if item.get("head") == head and item.get("branch")
                ),
                None,
            )
            if matched is not None:
                branch = matched["branch"]
        if branch:
            worktree = next(
                (wt for wt in worktrees.values() if wt.get("branch") == branch),
                None,
            )
    if branch is None:
        matched_wt = next((wt for wt in worktrees.values() if wt.get("head") == head), None)
        if matched_wt is not None:
            worktree = matched_wt
            branch = matched_wt.get("branch")
    outcomes = store.data.get("outcomes")
    scripted = outcomes.get("testChanges") if isinstance(outcomes, dict) else None
    if isinstance(scripted, dict) and branch in scripted:
        value = scripted[branch]
    elif scripted is not None and not isinstance(scripted, dict):
        value = scripted
    elif worktree and "testChanges" in worktree:
        value = worktree["testChanges"]
    else:
        value = None
    if isinstance(value, str):
        if value.startswith("error"):
            raise WorldError(value.removeprefix("error").lstrip(": ") or "test_changes error")
        if value.startswith("fail"):
            return Completed(args, 1, "", value.removeprefix("fail").lstrip(": "))
        return Completed(args, 0, value, "")
    if isinstance(value, dict):
        report = {
            "base": base,
            "mergeBase": base,
            "head": head,
            "testFiles": value.get("testFiles", len(value.get("findings", []))),
            "totals": value.get("totals", {}),
            "findings": value.get("findings", []),
            **{k: v for k, v in value.items() if k not in ("testFiles", "totals", "findings")},
        }
        return Completed(args, 0, json.dumps(report), "")
    skipped = (worktree or {}).get("testsSkipped") or []
    findings = [
        {
            "file": item.split(" > ", 1)[0],
            "kind": "skip-added",
            "detail": f"skips 0 -> 1 ({item})",
        }
        for item in skipped
    ]
    report = {
        "base": base,
        "mergeBase": base,
        "head": head,
        "testFiles": len(findings),
        "totals": {},
        "findings": findings,
    }
    return Completed(args, 0, json.dumps(report), "")


def worktree_run(
    args: tuple[str, ...], worktree: dict[str, Any], label: str, *, trunk_mode: bool = False
) -> Completed:
    """Answer a labelled run in a fixture worktree: its review record or a prequeue stage."""
    if label == "review-evidence":
        review = worktree.get("review")
        asked = args[args.index("--head") + 1] if "--head" in args[:-1] else worktree.get("head")
        reviewed = (review == "passed" and worktree.get("head") == asked) or (
            isinstance(review, dict) and review.get("head") == worktree.get("head") == asked
        )
        # 3 is the verifier's refusal (``scripts/review-record.mjs``'s ``REFUSED``).
        return Completed(args, 0 if reviewed else 3, "", "" if reviewed else "no review record")
    if label.startswith("prequeue:"):
        stage = label.split(":", 1)[1]
        results = worktree.get("prequeue", {})
        if stage not in results:
            if trunk_mode and "prequeue" not in worktree:
                return Completed(args, 0, "", "")
            raise WorldError(f"The fixture worktree has no result for the {stage} stage")
        outcome = str(results[stage])
        if outcome == "pass":
            return Completed(args, 0, "", "")
        return Completed(args, 1, outcome.removeprefix("fail").lstrip(": ").strip(), "")
    raise WorldError(f"The fixture cannot answer a {label} run")


def body_check_run(store: FixtureWorld, args: tuple[str, ...], cwd: str) -> Completed:
    """The adapter's ``body_check``: records the body (and parts) it was given in ``bodyChecks``
    and answers ``outcomes.bodyCheck``: ``ok`` (default), ``refuse: why`` (exit 3), ``exit N``
    or ``error: why`` (cannot run)."""
    from botcore_factory.review_parts import read_body_check_args

    body, parts = read_body_check_args(args)
    row: dict[str, Any] = {"cwd": cwd, "body": body, **({"parts": parts} if parts else {})}
    store.data.setdefault("bodyChecks", []).append(row)
    store.save()
    outcomes = store.data.get("outcomes")
    raw = outcomes.get("bodyCheck", "ok") if isinstance(outcomes, dict) else "ok"
    result = str(raw) if not isinstance(raw, dict) else "ok"
    if result.startswith("error"):
        raise WorldError(result.removeprefix("error").lstrip(": ") or "cannot run")
    if result.startswith("refuse"):
        return Completed(args, 3, "", result.removeprefix("refuse").lstrip(": "))
    if result.startswith("exit "):
        return Completed(args, int(result.split()[1]), "", result)
    return Completed(args, 0, "findings: the body has no Review section", "")


def units_run(store: FixtureWorld, args: tuple[str, ...]) -> Completed:
    """The adapter's ``units`` command: ``units`` maps a path prefix to the units it affects;
    each argument takes those of its longest matching prefix (``fail`` makes the run fail)."""
    table = store.data.get("units")
    if table is None:
        raise WorldError("The fixture has no units table")
    if table == "fail":
        return Completed(args, 1, "", "units failed")
    found: list[str] = []
    for arg in args:
        prefixes = [prefix for prefix in table if arg.startswith(prefix)]
        if prefixes:
            found += table[max(prefixes, key=len)]
    return Completed(args, 0, json.dumps(sorted(set(found))), "")
