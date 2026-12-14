"""Local Trunk commands: ``check-plan`` and ``change-get``.

Both are read-only commands reachable by cells, the foreman and the owner (and listed in
``CELL_COMMANDS``). Every refusal carries a structured recovery and a suggestion naming only
served factory commands.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from botcore_factory.changes import (
    DEFAULT_LIST_LIMIT,
    MAX_LIST_LIMIT,
    TERMINAL_CHANGE_STATES,
)
from botcore_factory.claims import current_claim
from botcore_factory.fixture_parts import FixtureGitHub
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input
from botcore_factory.trunk_units import (
    CandidateContext,
    UnitDeclarationError,
    plan_candidate_units,
)
from botcore_factory.world import IssueNotFound, WorldError

#: Cap nested lists in command outputs (Local Trunk proposal: Lists inside a result are capped
#: at 20 with a count of the rest).
CONFLICT_LIST_LIMIT = 20


def format_conflict_list(conflicts: Sequence[str], *, limit: int = CONFLICT_LIST_LIMIT) -> str:
    """Format up to ``limit`` conflicting paths, appending a count when more exist."""
    shown = ", ".join(conflicts[:limit])
    extra = len(conflicts) - limit
    return f"{shown} and {extra} more" if extra > 0 else shown


def check_plan(factory: Factory, worktree: str) -> dict[str, Any]:
    """Report the trunk's tip, whether ``worktree`` merges cleanly onto it, and any conflicts."""
    trunk = factory.world.trunk
    if trunk is None:
        raise Refusal(
            "NOT_CONFIGURED",
            "This repository is not configured for local trunk landing",
            "Configure landing='trunk' and trunk_repo under [plugins.factory] before calling "
            "check-plan",
            recovery=EXTERNAL,
        )
    git = factory.world.git
    try:
        branch = git.branch(worktree)
        head = git.head(worktree)
    except WorldError as exc:
        raise Refusal(
            "NOT_FOUND",
            f"No worktree at {worktree}: {exc}",
            "Pass the path of the cell's own worktree to check-plan",
            recovery=fix_input("worktree"),
        ) from exc
    if not branch:
        raise Refusal(
            "NOT_FOUND",
            f"{worktree} is not on a branch (detached HEAD)",
            "Check out a branch in the worktree, then run check-plan again",
            recovery=EXTERNAL,
        )
    dirty = git.uncommitted(worktree)
    if dirty:
        shown = format_conflict_list(dirty, limit=10)
        raise Refusal(
            "DIRTY_WORKTREE",
            f"{worktree} has uncommitted changes: {shown}",
            "Commit or remove uncommitted changes in the worktree, then run check-plan again",
            recovery=EXTERNAL,
            files=dirty,
        )
    base_ref = f"refs/heads/{factory.config.base_branch}"
    tip = trunk.tip(base_ref)
    outcome = trunk.check_merge(head, tip, worktree=worktree)
    conflicts = list(outcome.conflicts)
    unit_rows: list[dict[str, str]] = []
    reused: list[str] = []
    to_run: list[str] = []
    if outcome.clean:
        try:
            changed_paths = trunk.changed_files(worktree, tip)
            plan = plan_candidate_units(
                trunk,
                factory.world.processes,
                factory.config,
                CandidateContext(
                    tip=tip,
                    candidate_ref=outcome.head,
                    changed_paths=changed_paths,
                    head=head,
                    worktree=worktree,
                ),
            )
        except (UnitDeclarationError, WorldError) as exc:
            raise Refusal(
                "UNITS_FAILED",
                f"Could not compute unit check plan for {branch}: {exc}",
                "Fix the base branch's units declaration or check the trunk repository, then run "
                "check-plan again",
                recovery=EXTERNAL,
            ) from exc
        active_change: str | None = None
        for existing in factory.changes.find_by_branch(branch):
            if existing.get("state") not in TERMINAL_CHANGE_STATES:
                active_change = str(existing["change"])
                break
        for unit in plan.affected:
            statuses: list[str] = []
            for check in plan.checks:
                digest = plan.candidate_digests[(unit, check.name)]
                stored = factory.results.get(check.name, digest, change_id=active_change)
                statuses.append(stored.result if stored is not None else "unknown")
            if statuses and all(s == "passed" for s in statuses):
                unit_status = "passed"
                reused.append(unit)
            else:
                unit_status = "failed" if any(s == "failed" for s in statuses) else "unknown"
                if any(s == "unknown" for s in statuses):
                    to_run.append(unit)
            unit_rows.append({"unit": unit, "result": unit_status})

    data: dict[str, Any] = {
        "tip": tip,
        "mergeable": outcome.clean,
        "conflicts": conflicts[:CONFLICT_LIST_LIMIT],
        "units": unit_rows[:CONFLICT_LIST_LIMIT],
        "reused": reused[:CONFLICT_LIST_LIMIT],
        "toRun": to_run[:CONFLICT_LIST_LIMIT],
    }
    if len(conflicts) > CONFLICT_LIST_LIMIT:
        data["conflictsTotal"] = len(conflicts)
    if len(unit_rows) > CONFLICT_LIST_LIMIT:
        data["unitsTotal"] = len(unit_rows)
    if len(reused) > CONFLICT_LIST_LIMIT:
        data["reusedTotal"] = len(reused)
    if len(to_run) > CONFLICT_LIST_LIMIT:
        data["toRunTotal"] = len(to_run)
    return data


def _bounded(items: Sequence[Any], limit: int) -> tuple[list[Any], int | None]:
    seq = list(items)
    if len(seq) > limit:
        return seq[:limit], len(seq)
    return seq, None


def _enrich_issues(factory: Factory, raw_issues: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    github = factory.world.github
    enriched: list[dict[str, Any]] = []
    for item in raw_issues:
        row = dict(item)
        number = row.get("number")
        if isinstance(number, int) and not isinstance(number, bool):
            try:
                issue = github.get_issue(number)
            except (IssueNotFound, WorldError):
                pass
            else:
                row["state"] = issue.state.lower()
        enriched.append(row)
    return enriched


def _change_claim_state(factory: Factory, record: dict[str, Any]) -> str | None:
    explicit = record.get("claim")
    if isinstance(explicit, str) and explicit:
        return explicit
    raw_issues = record.get("issues") or []
    if not raw_issues:
        return None
    github = factory.world.github
    if isinstance(github, FixtureGitHub):
        fixture_claims: list[str] = []
        for item in raw_issues:
            number = item.get("number")
            if isinstance(number, int) and not isinstance(number, bool):
                try:
                    val = github.store.issue_data(number).get("claim")
                except (IssueNotFound, WorldError):
                    continue
                if isinstance(val, str) and val:
                    fixture_claims.append(val)
        if fixture_claims:
            return "held" if "held" in fixture_claims else fixture_claims[0]
    branch = str(record.get("branch") or "")
    now = factory.world.clock.now()
    try:
        listed = github.list_claims()
    except WorldError:
        listed = None
    for item in raw_issues:
        number = item.get("number")
        if not isinstance(number, int) or isinstance(number, bool):
            continue
        if listed is not None:
            claim = listed.get(number)
            if (
                claim is not None
                and (not branch or claim.branch == branch)
                and not claim.expired(now)
            ):
                return "held"
            continue
        try:
            comments = github.comments(number)
        except (IssueNotFound, WorldError):
            continue
        found = current_claim(comments, now)
        if found is not None and (not branch or found.branch == branch) and not found.expired(now):
            return "held"
    return None


def _normalize_ejection_view(raw: dict[str, Any]) -> dict[str, Any]:
    row = dict(raw)
    if "logPath" not in row and isinstance(row.get("log"), str) and row["log"]:
        row["logPath"] = row["log"]
    return row


def change_get(
    factory: Factory,
    *,
    change: str | None = None,
    branch: str | None = None,
    issue: int | None = None,
    commit: str | None = None,
    pr: int | None = None,
    include: Sequence[str] | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    """Read one change record by ``change``, ``branch``, ``issue``, ``commit`` or ``pr``."""
    size = DEFAULT_LIST_LIMIT if limit is None else limit
    if isinstance(size, bool) or size < 1 or size > MAX_LIST_LIMIT:
        raise Refusal(
            "VALIDATION_ERROR",
            f"limit must be between 1 and {MAX_LIST_LIMIT}; got {size}",
            "Pass a limit between 1 and 500, or omit limit for the default of 20",
            recovery=fix_input("limit"),
        )
    selectors = [
        (name, value)
        for name, value in (
            ("change", change),
            ("branch", branch),
            ("issue", issue),
            ("commit", commit),
            ("pr", pr),
        )
        if value is not None
    ]
    if not selectors:
        raise Refusal(
            "VALIDATION_ERROR",
            "Name one of change, branch, issue, commit or pr",
            "Pass change, branch, issue, commit or pr to change-get",
            recovery=fix_input("change"),
        )
    if len(selectors) > 1:
        names = ", ".join(name for name, _ in selectors)
        raise Refusal(
            "VALIDATION_ERROR",
            f"Pass only one selector to change-get; got {names}",
            "Pass exactly one of change, branch, issue, commit or pr to change-get",
            recovery=fix_input("change"),
        )
    key, value = selectors[0]
    store = factory.changes
    matches: list[dict[str, Any]]
    if key == "change":
        found = store.get(str(value))
        matches = [found] if found is not None else []
    elif key == "branch":
        matches = store.find_by_branch(str(value))
    elif key == "issue":
        matches = store.find_by_issue(int(value))
    elif key == "commit":
        matches = store.find_by_commit(str(value))
    else:
        matches = store.find_by_pr(int(value))

    if not matches:
        raise Refusal(
            "NOT_FOUND",
            f"No change record matches {key}={value!r}",
            "Use lane-status to see active changes, or check the selector and call change-get",
            recovery=call("lane-status"),
        )

    record = matches[0]
    include_set = set(include or ())
    ejections_raw = [_normalize_ejection_view(item) for item in record.get("ejections") or []]
    ejections, ejections_total = _bounded(ejections_raw, size)
    evidence, evidence_total = _bounded(record.get("evidence") or [], size)
    notes, notes_total = _bounded(record.get("notes") or [], size)
    holds, holds_total = _bounded(record.get("holds") or [], size)
    others_raw = [{"change": r["change"], "state": r["state"]} for r in matches[1:]]
    others, others_total = _bounded(others_raw, size)

    result: dict[str, Any] = {
        "change": record["change"],
        "branch": record["branch"],
        "title": record.get("title"),
        "issues": _enrich_issues(factory, record.get("issues") or []),
        "state": record["state"],
        "units": list(record.get("units") or []),
        "ejections": ejections,
        "evidence": evidence,
        "notes": notes,
        "holds": holds,
        "others": others,
    }
    claim_state = _change_claim_state(factory, record)
    if claim_state is not None:
        result["claim"] = claim_state
    if record.get("landed") is not None:
        result["landed"] = dict(record["landed"])
    if record.get("findings") is not None:
        result["findings"] = dict(record["findings"])
    if record.get("origin") is not None:
        result["origin"] = record["origin"]
    if record.get("author") is not None:
        result["author"] = record["author"]
    if record.get("reverts") is not None:
        result["reverts"] = record["reverts"]
    if record.get("revertedBy") is not None:
        result["revertedBy"] = record["revertedBy"]
    if record.get("pullRequest") is not None:
        result["pullRequest"] = record["pullRequest"]
    if "body" in include_set and record.get("body") is not None:
        body_val = record["body"]
        result["body"] = body_val if isinstance(body_val, dict) else {"text": str(body_val)}
    for field_name, total in (
        ("ejectionsTotal", ejections_total),
        ("evidenceTotal", evidence_total),
        ("notesTotal", notes_total),
        ("holdsTotal", holds_total),
        ("othersTotal", others_total),
    ):
        if total is not None:
            result[field_name] = total
    return result
