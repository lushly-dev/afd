"""Reverting pull requests the factory merged (``lane-revert``).

Every requested PR is verified against the lane's records and run state before any revert PR is
opened: a PR the factory never handled is refused ``NOT_FOUND`` (pointing to ``lane-report``),
a known factory PR that has not merged yet is refused ``NOT_MERGED``, and a PR already reverted
by the lane is refused ``ALREADY_REVERTED``.
"""

from __future__ import annotations

import contextlib
from collections.abc import Callable
from typing import Any

from botcore_factory import records
from botcore_factory.claims import format_time
from botcore_factory.runtime import EXTERNAL, RETRY, STOP, Factory, Refusal, call, fix_input
from botcore_factory.world import GatewayUnavailable, WorldError


def _is_pr_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _validate(prs: list[int], reason: str) -> tuple[list[int], str]:
    problems: list[str] = []
    if not isinstance(prs, list) or not prs:
        problems.append("prs must be a non-empty list of pull request numbers")
    elif any(not _is_pr_int(n) for n in prs):
        problems.append("prs must contain positive pull request numbers")
    elif len(set(prs)) != len(prs):
        problems.append("prs lists a pull request more than once")
    cleaned_reason = reason.strip() if isinstance(reason, str) else ""
    if not cleaned_reason:
        problems.append("reason is empty")
    if problems:
        raise Refusal(
            "VALIDATION_ERROR",
            "; ".join(problems),
            "Pass the merged pull request numbers from lane-report and the reason to revert them",
            recovery=fix_input("prs", "reason"),
        )
    return list(prs), cleaned_reason


def _classify_prs(
    factory: Factory, state: dict[str, Any]
) -> tuple[set[int], set[int], dict[int, int]]:
    """Return ``(merged_prs, known_unmerged_prs, reverted_by_pr)`` from records and state."""
    merged: set[int] = set()
    known: set[int] = set()
    reverted: dict[int, int] = {}
    for rec in factory.store.read_records():
        kind = rec.get("kind")
        if kind == "merged" and _is_pr_int(rec.get("pr")):
            merged.add(int(rec["pr"]))
        elif kind == "reverted" and _is_pr_int(rec.get("pr")) and _is_pr_int(rec.get("revertPr")):
            reverted[int(rec["pr"])] = int(rec["revertPr"])
    for run in state.get("runs", []):
        for item in run.get("prs") or []:
            if isinstance(item, dict) and _is_pr_int(item.get("number")):
                merged.add(int(item["number"]))
        for exp in run.get("experiences") or []:
            if isinstance(exp, dict) and _is_pr_int(exp.get("pr")):
                num = int(exp["pr"])
                known.add(num)
                if exp.get("state") == "merged":
                    merged.add(num)
    for bucket in ("queue", "held"):
        for entry in state.get(bucket, []):
            if _is_pr_int(entry.get("pr")):
                known.add(int(entry["pr"]))
    return merged, known - merged, reverted


def lane_revert(
    factory: Factory,
    prs: list[int],
    reason: str,
    guard: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Open one revert pull request for each factory-merged PR in ``prs``."""
    numbers, cleaned_reason = _validate(prs, reason)
    state = factory.store.read()
    merged_prs, unmerged_prs, reverted_prs = _classify_prs(factory, state)

    for pr in numbers:
        if pr in reverted_prs:
            raise Refusal(
                "ALREADY_REVERTED",
                f"PR #{pr} was already reverted by PR #{reverted_prs[pr]}",
                "Inspect or merge the existing revert PR instead of opening a second revert",
                recovery=STOP,
                revertPr=reverted_prs[pr],
            )
        if pr in merged_prs:
            continue
        if pr in unmerged_prs:
            live_state: str | None = None
            with contextlib.suppress(WorldError, KeyError):
                live_state = factory.world.github.pr_state(pr)
            if live_state == "MERGED":
                continue
            raise Refusal(
                "NOT_MERGED",
                f"PR #{pr} has not merged yet",
                "Wait for it to merge, or cancel it with lane-drop; lane-status shows its state",
                recovery=call("lane-status"),
            )
        raise Refusal(
            "NOT_FOUND",
            f"PR #{pr} was not merged by the factory",
            "lane-report lists the PRs each run merged",
            recovery=call("lane-report"),
        )

    # Enforce and persist the foreman's lease inside a store transaction right before opening
    # revert PRs on GitHub; once PRs are opened we always record them in records.jsonl even if
    # the lease later lapses mid-push.
    if guard is not None:
        with factory.store.update("lane-revert-lease") as locked_state:
            guard(locked_state)

    base = factory.config.base_branch
    created: list[dict[str, int]] = []
    for pr in numbers:
        try:
            revert_pr = factory.world.github.revert_pr(pr, cleaned_reason, base=base)
        except GatewayUnavailable as exc:
            if created:
                _record_reverts(factory, created, cleaned_reason)
            opened = ", ".join(f"#{item['revertPr']}" for item in created) or "none"
            raise Refusal(
                "GATEWAY_UNAVAILABLE",
                f"Opening revert PR for #{pr} failed: {exc}. Opened before it: {opened}",
                "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
                "retry the remaining PRs with lane-revert; do not write through gh",
                recovery=RETRY,
                revertPrs=[item["revertPr"] for item in created],
                **exc.details,
            ) from exc
        except WorldError as exc:
            if created:
                _record_reverts(factory, created, cleaned_reason)
            opened = ", ".join(f"#{item['revertPr']}" for item in created) or "none"
            raise Refusal(
                "WRITE_FAILED",
                f"Opening revert PR for #{pr} failed: {exc}. Opened before it: {opened}",
                "Check gateway status and git origin, then retry the remaining PRs with "
                "lane-revert",
                recovery=EXTERNAL,
                revertPrs=[item["revertPr"] for item in created],
            ) from exc
        created.append({"pr": pr, "revertPr": revert_pr})

    _record_reverts(factory, created, cleaned_reason)
    return {
        "revertPrs": [item["revertPr"] for item in created],
        "reverts": created,
        "reason": cleaned_reason,
    }


def _record_reverts(
    factory: Factory,
    created: list[dict[str, int]],
    reason: str,
) -> None:
    now = format_time(factory.world.clock.now())
    summary = ", ".join(f"#{item['pr']}->#{item['revertPr']}" for item in created)
    with factory.store.update(f"lane-revert {summary}") as state:
        run_id = state["lane"].get("runId")
        for item in created:
            factory.store.append_record(
                records.make(
                    "reverted",
                    now,
                    run_id,
                    pr=item["pr"],
                    revertPr=item["revertPr"],
                    reason=reason,
                )
            )
