"""Handing a reviewed branch to the lane: ``lane-enqueue``.

A cell calls it once, naming only its worktree, and ends its turn. Everything that can refuse is
checked before anything is written, in this order: the worktree and its branch, the cell
(``NOT_FOUND``), the lane host (``NOT_LANE_HOST``), uncommitted files (``DIRTY_WORKTREE``), the
review recorded for the exact head (``REVIEW_MISSING``, from the adapter's ``review_evidence``,
never from the caller; fast feedback only, since it runs the branch's own verifier: the lane's
check at validation binds, lushly-dev/afd#1308), the pull request body (``BODY_INVALID``, from
the adapter's ``body_check``, or ``BODY_CHECK_FAILED`` when it cannot run; fast feedback too: the
lane checks the body it posts), a repair's gate edits (``GATE_EDIT_IN_REPAIR``,
or ``GATE_CHECK_FAILED`` when they cannot be read) and the cheap checks (``PREQUEUE_FAILED``,
whose suggestion names the adapter's ``install`` command, since a new worktree fails them all).
Then the head is pushed to ``refs/factory/queue/<branch>`` on origin, the branch is queued (a
repair at the front) or held when the queue holds ``lane.queueMax`` branches, the ejection it
repairs is answered and an ``enqueued`` record is written.
"""

from __future__ import annotations

import os
import shlex
from collections.abc import Sequence
from pathlib import PurePosixPath
from typing import Any, Literal

from botcore_factory import change_report, dials, records, scope_hold
from botcore_factory.adapter import matches
from botcore_factory.body_check import (
    BODY_REFUSED,
    closing_keyword_reason,
    run_body_check,
    stray_closing_keyword,
)
from botcore_factory.changes import ChangeSubmission
from botcore_factory.claims import format_time
from botcore_factory.dequeue import ValidationStopUnconfirmed, dequeue_branch
from botcore_factory.events import answer, emit
from botcore_factory.gateway.reviews import review_refusal
from botcore_factory.labels import Trust, outside_reason
from botcore_factory.lane_base import MERGE_QUEUED, open_index
from botcore_factory.lane_host import read_lane_host
from botcore_factory.real_gateway import strip_closing_lines
from botcore_factory.review_parts import (
    read_part_files,
    validate_part_file_paths,
    validate_review_parts,
)
from botcore_factory.runtime import EXTERNAL, STOP, Factory, Refusal, call, fix_input
from botcore_factory.trunk_commands import CONFLICT_LIST_LIMIT, format_conflict_list
from botcore_factory.trunk_units import (
    CandidateContext,
    UnitDeclarationError,
    plan_candidate_units,
)
from botcore_factory.world import GatewayError, GatewayUnavailable, Issue, WorldError

FIRST_LINES = 20
MAX_SESSION_ISSUES = 50
REVIEW_TIMEOUT = 120  # Seconds; the verifier only reads a record.


def _first_lines(text: str) -> list[str]:
    return [line for line in text.strip().splitlines() if line.strip()][:FIRST_LINES]


def _worktree(factory: Factory, worktree: str) -> tuple[str, str]:
    git = factory.world.git
    try:
        branch, head = git.branch(worktree), git.head(worktree)
    except WorldError as exc:
        raise Refusal(
            "NOT_FOUND",
            f"No worktree at {worktree}: {exc}",
            "Pass the path of the cell's own worktree",
            recovery=fix_input("worktree"),
        ) from exc
    if not branch:
        raise Refusal(
            "NOT_FOUND",
            f"{worktree} is not on a branch (detached HEAD)",
            "Check out the cell's branch in its worktree, then lane-enqueue again",
            recovery=EXTERNAL,
        )
    scope_hold.check_branch(factory.store.read(), branch)
    return branch, head


def _check_host(factory: Factory) -> None:
    world = factory.world
    lane_host, me = read_lane_host(factory), world.machine.alias()
    if lane_host not in world.machine.names():
        where = f"the lane host is {lane_host}" if lane_host else "no lane host is set"
        raise Refusal(
            "NOT_LANE_HOST",
            f"This machine ({me}) is not the lane host: {where}",
            f"Use lane-handoff from this machine to hand the branch to {lane_host}, "
            "or run lane-enqueue on the lane host"
            if lane_host
            else "Stop and tell the foreman, who chooses the lane host with lane-host-set",
            recovery=call("lane-handoff") if lane_host else EXTERNAL,
        )


def _check_clean(factory: Factory, worktree: str) -> None:
    files = factory.world.git.uncommitted(worktree)
    if files:
        shown = ", ".join(files[:10]) + (f" and {len(files) - 10} more" if len(files) > 10 else "")
        raise Refusal(
            "DIRTY_WORKTREE",
            f"{worktree} has uncommitted changes: {shown}",
            "Commit them with git commit (or remove them), then lane-enqueue again",
            recovery=EXTERNAL,
            files=files,
        )


def gateway_review_refusal(record: dict[str, Any] | None, head: str) -> str | None:
    """Why the gateway's ``review-get`` answer does not show a passing review of ``head``, or
    None when it does (``gateway.reviews.review_refusal``, the rule the gateway records and
    publishes by, applied again here to whatever the record holds)."""
    return review_refusal(record, head)


def review_writer_refusal(record: dict[str, Any] | None, entry: dict[str, Any]) -> str | None:
    """Why a passing record is not one the queued ``entry``'s own writer made, or None.

    With the adapter's ``review_writer = "bound"`` the lane accepts only a record of the queued
    branch whose writer token was bound to that branch: a ``session`` writer for a session's
    hand-off and a ``cell`` writer otherwise (#4365)."""
    branch = entry.get("branch")
    kind = "session" if entry.get("session") else "cell"
    record = record or {}
    writer = record.get("writer")
    if record.get("branch") != branch:
        return (
            f"The review of {entry.get('head')} was recorded for {record.get('branch')}, "
            f"not {branch}"
        )
    if not isinstance(writer, dict):
        return f"No writer token bound to {branch} recorded its review"
    if writer.get("branch") != branch or writer.get("kind") != kind:
        return (
            f"The review was recorded by a {writer.get('kind')} writer of {writer.get('branch')}, "
            f"not a {kind} writer of {branch}"
        )
    return None


def record_review(factory: Factory, worktree: str, lanes: list[dict[str, Any]]) -> dict[str, Any]:
    """``review-record``: the worktree's committed head, with its lanes' verdicts, recorded
    through the factory gateway, where the lane reads it (``review_source = "gateway"``) and
    each push of that head publishes it as the ``factory/review`` check. The head is the
    worktree's own, so a caller cannot name another; an uncommitted change refuses, since it was
    not what the head holds."""
    branch, head = _worktree(factory, worktree)
    files = factory.world.git.uncommitted(worktree)
    if files:
        raise Refusal(
            "DIRTY_WORKTREE",
            f"{worktree} has uncommitted changes: {', '.join(files[:10])}",
            "Commit the reviewed work (and fold it, pnpm branch:squash) first, then record the "
            "review of that head",
            recovery=EXTERNAL,
            files=files,
        )
    factory.world.github.use_session_writer(worktree, branch)
    try:
        record = factory.world.github.record_review(branch, head, lanes)
    except GatewayError as exc:
        raise Refusal(
            exc.code,
            exc.error_message,
            "Read the gateway's message, fix what it names and record the review again",
            recovery=EXTERNAL,
        ) from exc
    except WorldError as exc:
        raise Refusal(
            "GATEWAY_UNAVAILABLE",
            f"The review of {head} could not be recorded: {exc}",
            "Start or check the factory gateway (FACTORY_GATEWAY_URL and its token, "
            "docs/operations/factory-gateway.md), then record the review again",
            recovery=EXTERNAL,
        ) from exc
    return {"branch": branch, **record}


def _check_review(
    factory: Factory,
    worktree: str,
    head: str,
    branch: str | None = None,
    *,
    session: bool = False,
) -> None:
    """Refuse a head the lane would eject as ``review-unverified``: with ``review_source =
    "gateway"`` one with no passing record, and with ``review_writer = "bound"`` too one whose
    record the queued ``branch``'s own writer did not make (#4365)."""
    if factory.config.review_source == "gateway":
        try:
            found = factory.world.github.review_get(head)
            refusal = gateway_review_refusal(found, head)
            if refusal is None and branch and factory.config.review_writer == "bound":
                entry = {"branch": branch, "head": head, **({"session": True} if session else {})}
                refusal = review_writer_refusal(found, entry)
        except GatewayUnavailable as exc:  # An outage is the gateway's, not the review's.
            raise Refusal(
                "GATEWAY_UNAVAILABLE",
                f"The review of {head} could not be read: {exc.error_message}",
                "Start or check the factory gateway (FACTORY_GATEWAY_URL and its token, "
                "docs/operations/factory-gateway.md), then lane-enqueue again",
                recovery=EXTERNAL,
            ) from exc
        except GatewayError as exc:  # Another refusal (a repository it does not serve...).
            raise Refusal(
                exc.code,
                f"The review of {head} could not be read: {exc.error_message}",
                "Read the gateway's message, fix what it names, then lane-enqueue again",
                recovery=EXTERNAL,
            ) from exc
        except WorldError as exc:  # The lookup never ran (no repository to ask about...).
            raise Refusal(
                "READ_FAILED",
                f"The review of {head} could not be read: {exc}",
                "Check the worktree's origin remote and the factory gateway "
                "(docs/operations/factory-gateway.md), then lane-enqueue again",
                recovery=EXTERNAL,
            ) from exc
        if refusal is not None:
            raise Refusal(
                "REVIEW_MISSING",
                f"No passing review is recorded for {head}: {refusal[:300]}",
                "Run prepare-pr in lane mode on this head (it records the review with the "
                "gateway's review-record, with this branch's own writer token), then "
                "lane-enqueue again",
                recovery=EXTERNAL,
            )
        return
    command = factory.config.review_evidence
    if not command:
        raise Refusal(
            "NOT_CONFIGURED",
            "The repository adapter names no review_evidence, so no head can show its review",
            "Set review_evidence under [plugins.factory]: the command that confirms the review "
            "recorded for {head}",
            recovery=EXTERNAL,
        )
    argv = [part.replace("{head}", head).replace("{worktree}", worktree) for part in command]
    try:
        done = factory.world.processes.run(
            argv, cwd=worktree, timeout=REVIEW_TIMEOUT, label="review-evidence"
        )
        failed, output = done.returncode != 0, done.stderr + "\n" + done.stdout
    except WorldError as exc:  # It could not run, or ran too long: no review is shown.
        failed, output = True, str(exc)
    if failed:
        why = _first_lines(output)[:1]
        raise Refusal(
            "REVIEW_MISSING",
            f"No passing review is recorded for {head}" + (f": {why[0][:300]}" if why else ""),
            "Run prepare-pr in lane mode on this head (it records the review), then "
            "lane-enqueue again",
            recovery=EXTERNAL,
        )


def _resolve_part_files(
    body_file: str | None,
    part_files: Sequence[str] | None,
    cell: dict[str, Any] | None,
) -> list[str]:
    """Resolve ordered review part files for this enqueue/handoff.

    Explicit ``part_files`` wins (``[]`` clears prior part files). Omitting both ``body_file`` and
    ``part_files`` inherits the previous attempt's ``partFiles`` alongside ``bodyFile``; supplying a
    new ``body_file`` without ``part_files`` treats the new render as single-body (``[]``).
    """
    if part_files is not None:
        return list(part_files)
    if body_file is None:
        prior = (cell or {}).get("partFiles")
        if isinstance(prior, list):
            return [str(p) for p in prior]
    return []


def _check_body(
    factory: Factory,
    worktree: str,
    body_file: str | None,
    closes: list[int] | None = None,
    part_files: Sequence[str] | None = None,
) -> tuple[str | None, list[str]]:
    """The adapter's ``body_check`` on the resolved body file (and optional ordered ``part_files``),
    from the cell's own worktree, after the gateway's closing-keyword rule and part-set checks.

    Fast feedback only, since it runs the branch's copy: the lane checks the whole body and parts
    again with the base's copy before it posts them, and ejects as ``body-invalid``. Returns the
    checked ``(body_text, ordered_parts)`` pair read from the worktree."""
    command = factory.config.body_check
    resolved_parts = list(part_files or ())
    if resolved_parts and not body_file:
        raise Refusal(
            "BODY_INVALID",
            "part_files were provided without a pull request body_file",
            "Pass body_file beside part_files (e.g. .factory/pr-body.md), then lane-enqueue or "
            "lane-handoff again, with nothing to commit",
            recovery=fix_input("body_file"),
        )
    if not body_file:
        return None, []
    body = factory.world.git.read_file(worktree, body_file)
    if not body:
        if resolved_parts:
            raise Refusal(
                "BODY_INVALID",
                f"The pull request body {body_file} is missing or empty while part_files "
                "were given",
                f"Write {body_file} beside part_files, then lane-enqueue or lane-handoff again, "
                "with nothing to commit",
                recovery=EXTERNAL,
            )
        return body, []
    parts: list[str] = []
    if resolved_parts:
        parts, read_err = read_part_files(factory.world.git.read_file, worktree, resolved_parts)
        if read_err is not None:
            raise Refusal(
                "BODY_INVALID",
                f"The pull request review parts were refused: {read_err}",
                "Pass every existing part-<k>.md written by findings.mjs render --parts, then "
                "lane-enqueue or lane-handoff again, with nothing to commit",
                recovery=EXTERNAL,
            )
        part_err = validate_review_parts(parts)
        if part_err is not None:
            raise Refusal(
                "BODY_INVALID",
                f"The pull request review parts were refused: {part_err}",
                "Pass the complete ordered part-1.md..part-N.md set from findings.mjs render "
                "--parts, then lane-enqueue or lane-handoff again, with nothing to commit",
                recovery=EXTERNAL,
            )
    keyword = stray_closing_keyword(body, closes or [])
    if keyword is not None:
        raise Refusal(
            "BODY_INVALID",
            f"The pull request body {body_file} was refused: {closing_keyword_reason(keyword)}",
            f"Remove the closing keyword from {body_file} (the lane closes the issues the cell "
            "names), then lane-enqueue or lane-handoff again, with nothing to commit",
            recovery=EXTERNAL,
        )
    if not command:
        return body, parts
    try:
        done = run_body_check(factory.world.processes, command, body, worktree, parts=parts)
    except WorldError as exc:  # It could not run, or ran too long.
        raise Refusal(
            "BODY_CHECK_FAILED",
            f"The pull request body {body_file} could not be checked: {str(exc)[:300]}",
            "Check that the adapter's body_check runs in the worktree, then lane-enqueue again",
            recovery=EXTERNAL,
        ) from exc
    if done.returncode == 0:
        return body, parts
    lines = _first_lines(done.stderr + "\n" + done.stdout)
    why = f": {lines[0][:300]}" if lines else ""
    if done.returncode != BODY_REFUSED:
        raise Refusal(
            "BODY_CHECK_FAILED",
            f"The pull request body {body_file} could not be checked (exit {done.returncode}){why}",
            "Check that the adapter's body_check runs in the worktree, then lane-enqueue again",
            recovery=EXTERNAL,
            lines=lines,
        )
    raise Refusal(
        "BODY_INVALID",
        f"The pull request body {body_file} was refused{why}",
        f"Correct {body_file} as the check says (it prints the form it expects), then "
        "lane-enqueue again, with nothing to commit",
        recovery=EXTERNAL,
        lines=lines,
    )


def gate_allowed(cell: dict[str, Any] | None, head: str) -> bool:
    """Whether the foreman's ``gate-allow`` covers this exact head: a later commit needs a new
    diagnosis, as a later commit needs ``measure-approve`` again."""
    allowed = (cell or {}).get("gateAllowed")
    return isinstance(allowed, dict) and bool(head) and allowed.get("head") == head


def repair_since(
    factory: Factory, branch: str, cell: dict[str, Any] | None, state: dict[str, Any], head: str
) -> tuple[str, str | None] | None:
    """For a branch ejected for a failing check whose ``head`` no ``gate-allow`` covers: the
    failing check's cause and the head it was ejected at (None when nothing kept it). None when
    its repair may edit gate paths.

    The cell keeps its latest failing-check ejection (``checkFailed``), so an ejection for another
    cause since then does not end the check; a cell from before it was kept is read from its
    last ejection."""
    if gate_allowed(cell, head):
        return None
    kept = (cell or {}).get("checkFailed")
    if isinstance(kept, dict) and kept.get("cause") in records.FAILING_CHECK_CAUSES:
        return str(kept["cause"]), kept.get("head")
    ejection = factory.store.last_ejection(branch)
    cause = ejection.get("cause") if ejection else None
    if ejection is None:
        events = [e for e in state["events"] if e.get("type") == "ejected"]
        event = next((e for e in reversed(events) if e.get("branch") == branch), None)
        cause = event.get("reason") if event else None
    if cause not in records.FAILING_CHECK_CAUSES:
        return None
    return cause, ejection.get("head") if ejection else None


def _check_gate(
    factory: Factory,
    worktree: str,
    branch: str,
    head: str,
    cell: dict[str, Any],
    state: dict[str, Any],
) -> None:
    """A branch ejected for a failing check may not come back with new gate-path edits.

    This is the cell's early answer; the lane checks again with its own copy of this code and
    of ``gate_paths`` before it validates (``Step.repair_gate_edits``)."""
    repair = repair_since(factory, branch, cell, state, head)
    if repair is None:
        return
    cause, since = repair
    # Only the branch's own change counts: a repair that rebases onto main, or merges it, brings
    # in main's gate edits too, and those are not the repair's (lushly-dev/afd#1374).
    # The base is the lane's own fetch, never a ref in the cell's worktree it could repoint.
    try:
        base = factory.world.git.fetch_base(factory.config.base_branch)
        edits = factory.world.git.repair_edits(
            worktree, base, since, lambda path: matches(path, factory.config.gate_paths)
        )
    except WorldError as exc:  # Unread is not clean: the repair waits.
        raise Refusal(
            "GATE_CHECK_FAILED",
            f"{branch} was ejected ({cause}) and its gate edits could not be read: {exc}",
            "Try lane-enqueue again; if it fails again, check the network and origin, and that "
            "the worktree still holds the ejected head's history",
            recovery=EXTERNAL,
        ) from exc
    if not edits:
        return
    raise Refusal(
        "GATE_EDIT_IN_REPAIR",
        f"{branch} was ejected ({cause}) and its repair edits gate paths: {', '.join(edits)}",
        "Repair it without editing these paths. If you find the gate edit is the right repair, "
        "stop and report that to your foreman, with what you found and this head; the repair "
        "waits for its decision",
        recovery=EXTERNAL,
        paths=edits,
        head=head,
    )


def _prequeue(factory: Factory, worktree: str) -> list[dict[str, Any]]:
    stages: list[dict[str, Any]] = []
    for stage in factory.config.prequeue:
        label = f"prequeue:{stage.name}"
        try:
            done = factory.world.processes.run(stage.run, cwd=worktree, label=label)
            failed, output = done.returncode != 0, done.stdout + "\n" + done.stderr
        except WorldError as exc:  # The stage could not run at all: it did not pass.
            failed, output = True, str(exc)
        if failed:
            lines = _first_lines(output)
            fix = f"fix what {stage.name} reports in the worktree, commit, then lane-enqueue again"
            install, extra = factory.config.install, {}
            if install:
                # A new cell worktree has no dependencies, so the first stage fails on a missing
                # tool rather than on the branch (lushly-dev/afd#1594): name the command to run.
                extra["install"] = list(install)
                fix = (
                    f"If the worktree is new or rebased and not installed since, run "
                    f"`{shlex.join(install)}` in it (and build what the stage imports), then "
                    f"lane-enqueue again, with nothing to commit. Otherwise {fix}"
                )
            raise Refusal(
                "PREQUEUE_FAILED",
                f"The {stage.name} stage failed: {lines[0] if lines else 'no output'}",
                fix[0].upper() + fix[1:],
                recovery=EXTERNAL,
                stage=stage.name,
                lines=lines,
                passed=[entry["name"] for entry in stages],
                **extra,
            )
        stages.append({"name": stage.name, "passed": True})
    return stages


def _profile_from_issues(issues: list[Issue]) -> str:
    """The issue's execution profile, which Measurement weighs a merge by."""
    profiles = [
        name.removeprefix("execution:")
        for issue in issues
        for name in issue.labels
        if name.startswith("execution:")
    ]
    return profiles[0] if profiles else "unknown"


def _read_test_changes(
    factory: Factory, worktree: str, branch: str, head: str
) -> tuple[dict[str, Any] | None, str | None]:
    """Advisory test-change report at enqueue (the lane runs the base's copy before validation)."""
    if not factory.config.test_changes:
        return None, None
    try:
        base = factory.world.git.fetch_base(factory.config.base_branch)
        report = change_report.run_report(
            factory, cwd=worktree, worktree=worktree, base=base, head=head
        )
        return report, base
    except WorldError as exc:
        raise Refusal(
            "TEST_CHANGES_FAILED",
            f"Could not read test changes for {branch}: {exc}",
            "Check that origin is reachable and the adapter's test_changes command prints valid "
            "JSON, then lane-enqueue again",
            recovery=EXTERNAL,
        ) from exc


def _check_inputs(
    factory: Factory,
    branch: str,
    body_file: str | None,
    part_files: Sequence[str] | None = None,
) -> None:
    if matches(branch, factory.config.ignore_branches):
        raise Refusal(
            "IGNORED_BRANCH",
            f"{branch} is a branch the lane never takes (ignore_branches)",
            "Merge it by hand: the release PR, for one, is operator work",
            recovery=STOP,
        )
    if body_file is not None:
        path = PurePosixPath(body_file.replace("\\", "/"))
        if not body_file or path.is_absolute() or ".." in path.parts or ":" in body_file:
            raise Refusal(
                "BODY_FILE_OUTSIDE",
                f"body_file must be a path inside the worktree: {body_file!r}",
                "Pass the PR body's path relative to the worktree, e.g. pr-body.md",
                recovery=fix_input("body_file"),
            )
    if part_files is not None:
        problem = validate_part_file_paths(part_files)
        if problem is not None:
            raise Refusal(
                "BODY_FILE_OUTSIDE",
                problem,
                "Pass ordered paths relative to the worktree in part_files, e.g. "
                "[.factory/review-parts/part-1.md, .factory/review-parts/part-2.md]",
                recovery=fix_input("part_files"),
            )


def _admit(
    factory: Factory,
    state: dict[str, Any],
    entry: dict[str, Any],
    repaired: bool,
    *,
    hold_reason: str | None = None,
    hold_reasons: list[str] | None = None,
) -> tuple[str, int, str | None]:
    """Queue the entry (a repair at the front, behind a branch already merging) or hold it when
    an owner hold applies (``gate-change``) or the queue is full.

    Replacing an existing validating entry stops its job or Loam OS run, destroys its machine and
    releases its slot hold through ``lane-drop``'s path before removing it. Raises
    :class:`ValidationStopUnconfirmed` (leaving the old entry and its slot hold intact) if the
    old validation cannot be confirmed stopped.
    """
    previous = next((e for e in state["queue"] if e.get("branch") == entry["branch"]), None)
    if previous is not None and previous.get("pr"):
        entry["pr"] = previous["pr"]  # Its PR stays open; the next push updates it.
    dequeue_branch(
        factory,
        state,
        entry["branch"],
        reason="superseded",
        delete_queue_ref=False,
        confirm_stop=True,
    )
    if hold_reason is not None:
        held_entry = {**entry, "state": "held", "holdReason": hold_reason}
        if hold_reasons:
            detail, lines = change_report.summarize_hold(hold_reasons)
            held_entry["holdReasons"] = lines
            held_entry["holdDetail"] = detail
        state["held"].append(held_entry)
        return "held", len(state["held"]), hold_reason
    most = dials.value(state["dials"], "lane.queueMax")
    if repaired:
        index = open_index(state["queue"])
        state["queue"].insert(index, entry)
        return "queued", index + 1, None
    if len(state["queue"]) >= most:
        state["held"].append({**entry, "holdReason": "queue-full"})
        return "held", len(state["held"]), "queue-full"
    state["queue"].append(entry)
    return "queued", len(state["queue"]), None


def _admit_or_refuse(
    factory: Factory,
    state: dict[str, Any],
    entry: dict[str, Any],
    repaired: bool,
    *,
    hold_reason: str | None = None,
    hold_reasons: list[str] | None = None,
) -> tuple[str, int, str | None]:
    try:
        return _admit(
            factory,
            state,
            entry,
            repaired,
            hold_reason=hold_reason,
            hold_reasons=hold_reasons,
        )
    except ValidationStopUnconfirmed as exc:
        raise Refusal(
            "VALIDATION_STOP_UNCONFIRMED",
            f"{entry['branch']}'s running validation could not be confirmed stopped: {exc.detail}",
            "Wait for the running validation to finish or stop it on the lane host, then "
            "lane-enqueue again; its slot was kept held so no other job shares it",
            recovery=EXTERNAL,
            **({"slot": exc.slot} if exc.slot else {}),
        ) from exc


def _find_cell(state: dict[str, Any], branch: str) -> dict[str, Any]:
    cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
    if cell is None or cell.get("session"):
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "The foreman registers a cell with cell-register before starting it; a branch "
            "without one cannot be queued (interactive sessions pass session=True)",
            recovery=EXTERNAL,
        )
    scope_hold.require_active(cell)
    cell_dict: dict[str, Any] = cell
    return cell_dict


def resolve_session_issues(
    issues: list[int] | None,
    body_text: str | None,
    existing_issues: list[int] | None = None,
) -> list[int]:
    """Validate explicit ``issues`` for an interactive session hand-off or extract standalone
    ``Closes #<n>`` numbers from ``body_text``, preserving prior explicit issues on repair when
    neither replacement issues nor ``Closes #N`` lines are provided."""
    if issues is not None:
        if any(not isinstance(n, int) or isinstance(n, bool) or n < 1 for n in issues):
            raise Refusal(
                "VALIDATION_ERROR",
                "issues must be positive issue numbers",
                "Pass positive integer issue numbers in issues, or omit it to infer from Closes #N",
                recovery=fix_input("issues"),
            )
        deduped = list(dict.fromkeys(issues))
        if len(deduped) > MAX_SESSION_ISSUES:
            raise Refusal(
                "VALIDATION_ERROR",
                f"issues lists {len(deduped)} numbers; at most {MAX_SESSION_ISSUES} are allowed",
                "List only the issues this pull request closes",
                recovery=fix_input("issues"),
            )
        return deduped
    if body_text:
        _, extracted = strip_closing_lines(body_text)
        if any(n < 1 for n in extracted):
            raise Refusal(
                "VALIDATION_ERROR",
                "PR body contains a non-positive Closes #<n> issue number",
                "Use positive issue numbers in Closes #N lines",
                recovery=EXTERNAL,
            )
        if len(extracted) > MAX_SESSION_ISSUES:
            raise Refusal(
                "VALIDATION_ERROR",
                f"PR body lists {len(extracted)} Closes #N issues; at most "
                f"{MAX_SESSION_ISSUES} are allowed",
                "List only the issues this pull request closes",
                recovery=EXTERNAL,
            )
        if extracted:
            return extracted
    if existing_issues:
        return [
            n
            for n in dict.fromkeys(existing_issues)
            if isinstance(n, int) and not isinstance(n, bool) and n >= 1
        ][:MAX_SESSION_ISSUES]
    return []


def check_session_route() -> None:
    """Refuse local ``session=True`` hand-offs when the caller is bound to ``/cell``."""
    route = (os.environ.get("FACTORY_GATEWAY_ROUTE") or "").strip().strip("/")
    if route == "cell" or os.environ.get("FACTORY_CELL") == "1":
        raise Refusal(
            "FORBIDDEN",
            "Factory cells cannot submit interactive session=True hand-offs",
            "Use lane-handoff without session=True on a registered cell branch, or run from "
            "an interactive /session",
            recovery=EXTERNAL,
        )


def check_session_branch(factory: Factory, branch: str, existing: dict[str, Any] | None) -> None:
    """Guard an interactive session hand-off against targeting the base branch or a fleet cell."""
    check_session_route()
    if branch == factory.config.base_branch:
        raise Refusal(
            "VALIDATION_ERROR",
            f"Cannot hand off the base branch {branch}",
            "Switch to a feature branch before handing off to the lane",
            recovery=EXTERNAL,
        )
    if existing is not None and not existing.get("session"):
        raise Refusal(
            "ALREADY_EXISTS",
            f"{branch} is already registered as a fleet cell",
            "Hand off a fleet cell without session=True, or use a separate branch for a session",
            recovery=EXTERNAL,
        )


def make_session_cell(
    branch: str,
    *,
    machine: str,
    issues: list[int],
    at: str,
    title: str | None = None,
    body_file: str | None = None,
) -> dict[str, Any]:
    """Create an unseated cell record for an interactive ``/session`` hand-off."""
    return {
        "branch": branch,
        "issues": list(issues),
        "route": "session",
        "plan": "session",
        "session": True,
        "machine": machine,
        "claimMachine": machine,
        "state": "queued",
        "ejections": 0,
        "excused": 0,
        "registeredAt": at,
        **({"title": title} if title is not None else {}),
        **({"bodyFile": body_file} if body_file is not None else {}),
    }


def _read_body_text_quiet(factory: Factory, worktree: str, body_file: str | None) -> str | None:
    if not body_file:
        return None
    try:
        return factory.world.git.read_file(worktree, body_file)
    except WorldError:
        return None


def _resolve_enqueue_cell(
    factory: Factory,
    snapshot_state: dict[str, Any],
    worktree: str,
    branch: str,
    title: str | None,
    body_file: str | None,
    *,
    session: bool,
    issues: list[int] | None,
) -> tuple[dict[str, Any], list[int]]:
    if not session:
        return _find_cell(snapshot_state, branch), []
    existing = next((c for c in snapshot_state["cells"] if c.get("branch") == branch), None)
    check_session_branch(factory, branch, existing)
    resolved_body_file = body_file or (existing or {}).get("bodyFile")
    body_text = _read_body_text_quiet(factory, worktree, resolved_body_file)
    session_issues = resolve_session_issues(
        issues, body_text, (existing or {}).get("issues") if existing else None
    )
    cell = (
        {**existing, "issues": session_issues}
        if existing is not None
        else make_session_cell(
            branch,
            machine=factory.world.machine.alias(),
            issues=session_issues,
            at=format_time(factory.world.clock.now()),
            title=title,
            body_file=resolved_body_file,
        )
    )
    return cell, session_issues


def _ensure_locked_cell(
    factory: Factory,
    state: dict[str, Any],
    branch: str,
    now: str,
    title: str | None,
    body_file: str | None,
    *,
    session: bool,
    session_issues: list[int],
) -> dict[str, Any]:
    if not session:
        return _find_cell(state, branch)
    existing = next((c for c in state["cells"] if c.get("branch") == branch), None)
    check_session_branch(factory, branch, existing)
    scope_hold.check_target(state, None, None, session_issues)
    if existing is None:
        created = make_session_cell(
            branch,
            machine=factory.world.machine.alias(),
            issues=session_issues,
            at=now,
            title=title,
            body_file=body_file,
        )
        state["cells"].append(created)
        return created
    existing["issues"] = list(session_issues)
    existing_dict: dict[str, Any] = existing
    return existing_dict


def _check_trunk_conflict(
    factory: Factory, worktree: str, branch: str, head: str
) -> tuple[str, str] | None:
    """In trunk mode, verify ``head`` merges onto ``main`` before accepting; ``(tip, tree)``."""
    trunk = factory.world.trunk
    if trunk is None:
        return None
    tip = trunk.tip(f"refs/heads/{factory.config.base_branch}")
    merged = trunk.check_merge(head, tip, worktree=worktree)
    if not merged.clean:
        shown = format_conflict_list(merged.conflicts)
        raise Refusal(
            "CONFLICT",
            f"{branch} conflicts with {factory.config.base_branch}: {shown}",
            "Run check-plan to see the tip and conflicting files, rebase onto the tip in "
            "details, then lane-enqueue again",
            recovery=EXTERNAL,
            tip=tip,
            conflicts=list(merged.conflicts[:CONFLICT_LIST_LIMIT]),
            **(
                {"conflictsTotal": len(merged.conflicts)}
                if len(merged.conflicts) > CONFLICT_LIST_LIMIT
                else {}
            ),
        )
    return tip, merged.head


def _plan_trunk_units(
    factory: Factory,
    worktree: str,
    branch: str,
    head: str,
    tip: str,
    merged_tree: str,
    changed_paths: list[str],
) -> list[str]:
    """Compute affected units for ``branch`` against ``tip`` using the base's declaration."""
    trunk = factory.world.trunk
    if trunk is None:
        return []
    try:
        plan = plan_candidate_units(
            trunk,
            factory.world.processes,
            factory.config,
            CandidateContext(
                tip=tip,
                candidate_ref=merged_tree,
                changed_paths=changed_paths,
                head=head,
                worktree=worktree,
            ),
        )
    except (UnitDeclarationError, WorldError) as exc:
        raise Refusal(
            "UNITS_FAILED",
            f"Could not determine affected units for {branch}: {exc}",
            "Fix the base branch's units declaration or check the trunk repository, then run "
            "lane-enqueue again",
            recovery=EXTERNAL,
        ) from exc
    return list(plan.affected)


def _read_enqueue_issues(factory: Factory, cell: dict[str, Any]) -> list[Issue]:
    rows: list[Issue] = []
    for number in cell.get("issues", []):
        if factory.trunk_mode:
            try:
                rows.append(factory.world.github.get_issue(number))
            except GatewayUnavailable:
                raise
            except WorldError:
                continue
        else:
            rows.append(factory.world.github.get_issue(number))
    return rows


def _check_outside_work(
    factory: Factory,
    branch: str,
    cell: dict[str, Any],
    issue_rows: list[Issue],
    trust: Trust | None | Literal[False] = False,
) -> None:
    """Refuse a branch whose issues include outside work the owner has not accepted (#4149).

    A session's hand-off makes its cell here, without cell-register, so this is where its
    issues meet the author rule; a fleet cell's are judged again, in case the acceptance was
    withdrawn or the issue edited since. Every status counts: the branch closes the issue. The
    list and the adapter key that names it are read from the base, not this checkout (#4164),
    and the refusal says which copy was read.
    """
    if trust is False:  # Not read by the caller.
        trust = factory.base_trust()
    if trust is None:
        return
    if trust.transient:
        raise Refusal(
            "GATE_CHECK_FAILED",
            f"{branch}'s issues could not be judged: {trust.problem}",
            "Check the network and origin, then call again; nothing was judged outside",
            recovery=EXTERNAL,
            trustedAuthors=trust.details(),
        )
    read = {issue.number for issue in issue_rows}
    unread = [number for number in cell.get("issues", []) if number not in read]
    reasons = [f"#{number} could not be read" for number in unread]
    for issue in issue_rows:
        reason = outside_reason(
            issue.labels, author=issue.author, acceptance=issue.acceptance, trust=trust
        )
        if reason is not None:
            reasons.append(f"#{issue.number} is {reason}")
    if reasons:
        raise Refusal(
            "NOT_DISPATCHABLE",
            f"{branch} closes work the owner has not accepted: {'; '.join(reasons)}"
            + (f" (judged by the trusted-author list on {trust.source})" if trust.source else ""),
            "Leave it to the owner: only the owner adds intake:accepted, after reading the issue "
            "as it now stands. Defer it with needs:decision, assigned to the owner; the branch "
            "can be enqueued once the owner has accepted every issue it closes",
            recovery=EXTERNAL,
            reasons=reasons,
            trustedAuthors=trust.details(),
        )


def _record_trunk_enqueue(
    factory: Factory,
    state: dict[str, Any],
    entry: dict[str, Any],
    cell: dict[str, Any],
    *,
    worktree: str,
    placed: str,
    base: str | None,
    now: str,
) -> str | None:
    if not factory.trunk_mode:
        return None
    branch = entry["branch"]
    units = list(entry.get("units") or [])
    resolved_body = _read_body_text_quiet(factory, worktree, entry.get("bodyFile"))
    change_record = factory.changes.create_or_reuse_for_branch(
        ChangeSubmission(
            branch=branch,
            state=placed,
            head=entry["head"],
            base=base,
            issues=cell.get("issues", []),
            title=entry.get("title"),
            body=resolved_body,
            units=units,
            run_id=state["lane"].get("runId"),
            at=now,
            change_id=cell.get("change"),
        )
    )
    change_id = str(change_record["change"])
    entry["change"] = change_id
    entry["units"] = units
    if placed == "held" and state["held"] and state["held"][-1].get("branch") == branch:
        state["held"][-1]["change"] = change_id
        state["held"][-1]["units"] = units
    cell["change"] = change_id
    return change_id


def _changed_files(factory: Factory, worktree: str, branch: str, base: str) -> list[str]:
    try:
        if factory.world.trunk is not None:
            return factory.world.trunk.changed_files(worktree, base)
        return factory.world.git.changed_files(worktree, base)
    except WorldError as exc:
        raise Refusal(
            "GATE_CHECK_FAILED",
            f"{branch}'s changed files could not be read against "
            f"{factory.config.base_branch}: {exc}",
            "Check the worktree and base ref, then lane-enqueue again",
            recovery=EXTERNAL,
        ) from exc


def enqueue(
    factory: Factory,
    worktree: str,
    title: str | None,
    body_file: str | None,
    *,
    session: bool = False,
    issues: list[int] | None = None,
    part_files: list[str] | None = None,
) -> dict[str, Any]:
    """The checks run outside the state lock (the cheap stages take minutes); the worktree is
    read again under it, so what joins the queue is the head that was checked."""
    branch, head = _worktree(factory, worktree)
    _check_inputs(factory, branch, body_file, part_files)
    snapshot_state = factory.store.read()
    cell, session_issues = _resolve_enqueue_cell(
        factory,
        snapshot_state,
        worktree,
        branch,
        title,
        body_file,
        session=session,
        issues=issues,
    )
    _check_host(factory)
    _check_clean(factory, worktree)
    _check_review(factory, worktree, head, branch, session=bool(cell.get("session")))
    resolved_part_files = _resolve_part_files(body_file, part_files, cell)
    _check_body(
        factory,
        worktree,
        body_file or cell.get("bodyFile"),
        list(cell.get("issues") or []),
        resolved_part_files,
    )
    _check_gate(factory, worktree, branch, head, cell, snapshot_state)
    stages = _prequeue(factory, worktree)
    trunk_merge = _check_trunk_conflict(factory, worktree, branch, head)
    trunk_tip = trunk_merge[0] if trunk_merge is not None else None
    trunk_tree = trunk_merge[1] if trunk_merge is not None else None
    issue_rows = _read_enqueue_issues(factory, cell)
    profile = _profile_from_issues(issue_rows)
    report, base = _read_test_changes(factory, worktree, branch, head)
    hold_reasons: list[str] = []
    is_factory = change_report.is_factory_branch(issue_rows, cell)
    if base is None:
        base = trunk_tip
    if base is None:
        try:
            base = factory.world.git.fetch_base(factory.config.base_branch)
        except WorldError as exc:
            raise Refusal(
                "GATE_CHECK_FAILED",
                f"{branch}'s gate changes could not be read against "
                f"{factory.config.base_branch}: {exc}",
                "Check the network and origin, then lane-enqueue again",
                recovery=EXTERNAL,
            ) from exc
    # After the gate's own read of the base, so a base that cannot be fetched is refused as
    # GATE_CHECK_FAILED, its cause, before the author rule reads the list from it (#4164).
    _check_outside_work(factory, branch, cell, issue_rows)
    changed_paths = _changed_files(factory, worktree, branch, base)
    trunk_units = (
        _plan_trunk_units(factory, worktree, branch, head, trunk_tip, trunk_tree, changed_paths)
        if trunk_tip is not None and trunk_tree is not None
        else []
    )
    if is_factory:
        changed_gate = [path for path in changed_paths if matches(path, factory.config.gate_paths)]
        hold_reasons = change_report.check_less_reasons(report, gate_paths=changed_gate)
    narrowing = change_report.narrowing_decision_reasons(
        changed_paths, lambda rel: factory.world.git.read_file(worktree, rel)
    )
    for reason in narrowing:
        if reason not in hold_reasons:
            hold_reasons.append(reason)
    with factory.store.update(f"lane-enqueue {branch}") as state:
        now = format_time(factory.world.clock.now())
        cell = _ensure_locked_cell(
            factory,
            state,
            branch,
            now,
            title,
            body_file,
            session=session,
            session_issues=session_issues,
        )
        if hold_reasons and change_report.is_gate_change_approved(cell, head):
            hold_reasons = []
        waiting = next((e for e in state["queue"] if e.get("branch") == branch), None)
        if waiting is not None and waiting.get("state") == MERGE_QUEUED:
            raise Refusal(
                "MERGE_QUEUED",
                f"{branch} is in GitHub's merge queue as PR {waiting.get('pr')}, which locks "
                "the branch: nothing can be pushed to it",
                "Wait: the lane lands it when it merges, and ejects it when it leaves the "
                "queue, after which lane-enqueue takes the new head",
                recovery=EXTERNAL,
            )
        if factory.world.git.head(worktree) != head or factory.world.git.uncommitted(worktree):
            raise Refusal(
                "HEAD_MOVED",
                f"{worktree} changed while its checks ran (they checked {head})",
                "Commit everything, then lane-enqueue again: the checks run on the new head",
                recovery=EXTERNAL,
            )
        factory.world.github.use_session_writer(worktree, branch)
        try:
            factory.world.git.push_queue_ref(worktree, branch, head)
        except GatewayUnavailable:
            raise
        except WorldError as exc:
            raise Refusal(
                "WRITE_FAILED",
                f"Pushing {head} to refs/factory/queue/{branch} on origin failed: {exc}",
                "Nothing was queued. Check the network and origin, then lane-enqueue again",
                recovery=EXTERNAL,
            ) from exc
        attempt = factory.store.next_attempt(branch)
        first_enqueued_at = factory.store.first_enqueued(branch) or now
        repaired = cell.get("state") == "ejected"
        title = title or cell.get("title")
        resolved_part_files = _resolve_part_files(body_file, part_files, cell)
        body_file = body_file or cell.get("bodyFile")
        entry = {
            "branch": branch,
            "head": head,
            "attempt": attempt,
            "enqueuedAt": now,
            "title": title,
            "bodyFile": body_file,
            **({"partFiles": resolved_part_files} if resolved_part_files else {}),
            "issues": cell.get("issues", []),
            **({"units": trunk_units, "changed": changed_paths} if factory.trunk_mode else {}),
            **({"session": True} if session else {}),
            **({"testChanges": report} if report is not None else {}),
        }
        gate_hold = change_report.GATE_CHANGE_HOLD if hold_reasons else None
        placed, position, hold_reason = _admit_or_refuse(
            factory, state, entry, repaired, hold_reason=gate_hold, hold_reasons=hold_reasons
        )
        change_id = _record_trunk_enqueue(
            factory,
            state,
            entry,
            cell,
            worktree=worktree,
            placed=placed,
            base=trunk_tip or base,
            now=now,
        )
        cell.update(state=placed, head=head, title=title, bodyFile=body_file, worktree=worktree)
        if resolved_part_files:
            cell["partFiles"] = resolved_part_files
        else:
            cell.pop("partFiles", None)
        for key in ("bodyParts", "bodyText", "question", "parkedAt"):
            cell.pop(key, None)
        if report is not None:
            cell["testChanges"] = report
        answered = answer(state, "lane-enqueue", now, branch=branch)
        if gate_hold:
            detail, lines = change_report.summarize_hold(hold_reasons)
            emit(
                state,
                now,
                "gate-change-held",
                change=change_id,
                branch=branch,
                reason=gate_hold,
                detail=detail,
                lines=lines,
                needsOwner=gate_hold,
            )
        record = records.make(
            "enqueued",
            now,
            state["lane"].get("runId"),
            branch=branch,
            attempt=attempt,
            head=head,
            issues=cell.get("issues", []),
            plan=cell.get("plan"),
            route=cell.get("route"),
            profile=profile,
            state=placed,
            firstEnqueuedAt=first_enqueued_at,
            position=position,
            holdReason=hold_reason,
            repair=repaired,
            **({"testChanges": report} if report is not None else {}),
        )
        factory.store.append_record(record)
    return _enqueue_result(
        entry,
        state=placed,
        position=position,
        stages=stages,
        answered=answered,
        trunk_units=trunk_units if factory.trunk_mode else None,
        hold_reason=hold_reason,
        hold_reasons=hold_reasons,
    )


def _enqueue_result(
    entry: dict[str, Any],
    *,
    state: str,
    position: int,
    stages: list[dict[str, Any]],
    answered: list[str],
    trunk_units: list[str] | None,
    hold_reason: str | None,
    hold_reasons: list[str],
) -> dict[str, Any]:
    change_id = entry.get("change")
    result: dict[str, Any] = {
        "state": state,
        "position": position,
        "head": entry["head"],
        "branch": entry["branch"],
        "attempt": entry["attempt"],
        "prequeue": {"stages": stages},
        "answered": answered,
        **({"change": change_id} if change_id is not None else {}),
        **({"session": True} if entry.get("session") else {}),
    }
    if trunk_units is not None:
        result["units"] = trunk_units[:CONFLICT_LIST_LIMIT]
        if len(trunk_units) > CONFLICT_LIST_LIMIT:
            result["unitsTotal"] = len(trunk_units)
    if hold_reason is not None:
        result["holdReason"] = hold_reason
    if hold_reasons:
        detail, lines = change_report.summarize_hold(hold_reasons)
        result["holdReasons"] = lines
        result["holdDetail"] = detail
    if entry.get("testChanges") is not None:
        result["testChanges"] = entry["testChanges"]
    return result
