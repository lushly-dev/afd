"""One enqueue-only request for a lane attempt ejected by a documented group failure."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from botcore_factory import events, lane_flake, queue
from botcore_factory.lane_base import MERGE_QUEUED, LaneTrouble
from botcore_factory.world import LANE_HOST_VARIABLE, GatewayError, MergeProgress, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step

# The exact detail written by Merging.left_queue, including before #5298. A head-check
# failure, an attribution verdict or an additional diagnostic cannot match.
_GROUP = re.compile(
    r"ci-ok failed on ([0-9a-f]{40}), the commit the merge queue built for PR ([1-9]\d*)"
)
_SHA = re.compile("[0-9a-f]{40}")
_PRE_WRITE = {
    "WRITE_BUDGET_EXCEEDED",
    "SCOPE_PROTECTED",
    "VALIDATION_ERROR",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "REPO_NOT_ALLOWED",
    "COMMAND_NOT_FOUND",
    "VALIDATION_MISSING",
    "SECURITY_REVIEW_NOT_PASSED",
    "HEAD_MOVED",
    "UNLISTED_CLOSING_REF",
    "CHECK_NOT_REQUIRED",
    "CHECKS_NOT_PASSED",
    "MERGE_QUEUE_NOT_ENABLED",
    "NOT_MERGEABLE",
    "CLAIM_LOST",
}


class Ineligible(Exception):
    """Leave the source ejection open."""


def _attempt(step: Step, event: dict[str, Any]) -> dict[str, Any]:
    branch = event.get("branch")
    match = _GROUP.fullmatch(event.get("detail") or "")
    if (
        event.get("type") != "ejected"
        or not events.is_open(event)
        or event.get("reason") != "ci-failed"
        or not branch
        or not match
        or event.get("lines") != [event["detail"]]
    ):
        raise Ineligible("Expected an open, unambiguous ci-ok merge-group ejection")
    cell = step.cell(branch)
    if not cell or cell.get("state") != "ejected" or not event.get("at"):
        raise Ineligible("No ejected cell for this event")
    last = cell.get("lastEjection") or {}
    attempt = last.get("attempt")
    store = step.factory.store
    record = store.last_ejection(branch) or {}
    if (
        type(attempt) is not int
        or attempt < 1
        or store.next_attempt(branch) != attempt + 1
        or last.get("at") != event["at"]
        or last.get("cause") != "ci-failed"
        or record.get("attempt") != attempt
        or record.get("cause") != "ci-failed"
        or record.get("at") != event["at"]
        or record.get("detail") != event["detail"]
        or not record.get("runId")
        or record.get("failureCount")
    ):
        raise Ineligible("Ejection does not identify the latest recorded attempt")
    if step.lane.get("readmitted", {}).get(branch, 0) >= attempt:
        raise Ineligible("Retry already spent on this attempt")
    rows = [
        r for r in store.read_records() if r.get("branch") == branch and r.get("attempt") == attempt
    ]
    enqueued = [r for r in rows if r["kind"] == "enqueued"]
    validated = [r for r in rows if r["kind"] == "validated"]
    if (
        len(enqueued) != 1
        or not validated
        or rows[0] != enqueued[0]
        or [r for r in rows if r["kind"] != "ejection-excused"][-1] != record
        or any(r["kind"] == "merged" for r in rows)
    ):
        raise Ineligible("Missing original enqueue or validation")
    original, passed = enqueued[0], validated[-1]
    head, pushed = original.get("head"), cell.get("pushedHead")
    issues = original.get("issues")
    if (
        not _SHA.fullmatch(head or "")
        or head != record.get("head")
        or head != cell.get("head")
        or not _SHA.fullmatch(pushed or "")
        or passed.get("head") != pushed
        or passed.get("outcome") != "passed"
        or not passed.get("base")
        or not isinstance(issues, list)
        or any(type(i) is not int or i <= 0 for i in issues)
        or issues != cell.get("issues")
    ):
        raise Ineligible("Original head, validation, pushed head or closing references disagree")
    return {
        "branch": branch,
        "attempt": attempt,
        "head": head,
        "pushedHead": pushed,
        "validatedHead": pushed,
        "base": passed["base"],
        "pr": int(match[2]),
        "issues": issues,
        "originalRun": record["runId"],
        "group": match[1],
        "session": bool(cell.get("session")),
        "handoff": bool(cell.get("handoff")),
        "machine": cell.get("machine"),
        "advanced": any(r["kind"] == "base-advanced" for r in rows),
        "enqueuedAt": original["at"],
    }


def _verify(step: Step, entry: dict[str, Any]) -> MergeProgress:
    github = step.world.github
    branch, head, pr = entry["branch"], entry["pushedHead"], entry["pr"]
    if (
        step.factory.trunk_mode
        or github.repository() != "lushly-dev/afd"
        or step.config.base_branch != "main"
        or step.config.required_check != "ci-ok"
        or step.config.review_source != "gateway"
    ):
        raise Ineligible("Requires AFD's lane route, main, ci-ok and gateway review")
    if (
        step.lane.get("paused")
        or step.lane.get("draining")
        or step.lane.get("stopRequested")
        or step.lane.get("gateOwed")
        or step.lane.get("coverage")
        or step.lane.get("checkpointBuild")
        or step.lane.get("checkpointCleanup")
        or any(e.get("state") == "validating" for e in step.state["queue"])
        or step.in_merge_step()
        or any(e["branch"] == branch for e in step.state["queue"] + step.state["held"])
    ):
        raise Ineligible("Lane paused, draining, held or already merging")
    if not lane_flake.documented_failure(github, entry["group"]):
        raise Ineligible("Group does not show only the documented #4647 PG19 deadline failure")
    review = github.review_get(entry["head"])
    why = queue.gateway_review_refusal(review, entry["head"])
    if not why and step.config.review_writer == "bound":
        why = queue.review_writer_refusal(review, entry)
    if why or not review or review.get("branch") != branch:
        raise Ineligible(why or "Review is for another branch")
    # The normal merge can requeue for validation. This path may only refuse.
    base = step.base_head(fresh=True)
    if base != entry["base"]:
        reason = step.why_validate_again(entry, entry["base"], base)
        if reason:
            raise Ineligible(f"Main requires revalidation: {reason}")
        entry.update(validatedBase=entry["base"], base=base, advanced=True)
    entry["changed"] = list(github.pr_change(pr).files)
    required = github.required_checks("main")
    checks = github.commit_checks(head)
    if "ci-ok" not in required or any(checks.get(k) != "success" for k in required):
        raise Ineligible("Required PR checks are not all green")
    if any(v not in ("success", "skipped") for v in checks.values()):
        raise Ineligible("PR checks are incomplete or failing")
    if any(github.check_status(pr, name, head) != "success" for name in required):
        raise Ineligible("Required check did not pass on the pushed head")
    pulls = [p for p in github.open_pull_requests() if p.number == pr]
    if (
        len(pulls) != 1
        or pulls[0].branch != branch
        or pulls[0].base != "main"
        or pulls[0].cross_repository
        or pulls[0].foreign_closes
        or set(pulls[0].closes) != set(entry["issues"])
    ):
        raise Ineligible("Original PR is not open against main from this branch")
    if github.get_variable(LANE_HOST_VARIABLE) not in step.world.machine.names():
        raise Ineligible("Lane host changed")
    before = github.merge_progress(pr)
    if (
        before.state != "OPEN"
        or before.head != head
        or before.pending
        or not before.queue_required
        or not before.removed_at
        or before.removal_reason.lower() != "failed_checks"
        or before.removed_commit != entry["group"]
    ):
        raise Ineligible("PR, head or queue removal changed")
    if (
        before.closes_truncated
        or before.foreign_closes
        or set(before.closes) != set(entry["issues"])
    ):
        raise Ineligible("Closing references do not match the original attempt")
    return before


def _refused(event_id: str, reason: str) -> dict[str, Any]:
    return {"sourceEvent": event_id, "outcome": "refused", "detail": reason}


def request(step: Step, event_id: str) -> dict[str, Any]:
    """Under the lane and state locks. Only this function can spend a retry."""
    if not step.world.github.on_lane_route():
        return _refused(event_id, "Only the lane route can request readmission")
    pending = reconcile(step)
    if pending is not None:
        return pending
    sources = [e for e in step.state["events"] if e["id"] == event_id]
    if len(sources) != 1:
        return _refused(event_id, "Missing or ambiguous event")
    try:
        entry = _attempt(step, sources[0])
    except Ineligible as exc:
        return _refused(event_id, str(exc))
    branch, pr, head = entry["branch"], entry["pr"], entry["pushedHead"]
    fields = {k: entry[k] for k in ("branch", "attempt", "pr", "group", "originalRun")}
    fields.update(sourceEvent=event_id, head=head, flake=lane_flake.FLAKE)
    try:
        before = _verify(step, entry)
    except (Ineligible, LaneTrouble, WorldError) as exc:
        return step.event("queue-readmission", **fields, outcome="refused", detail=str(exc))

    # The counter belongs to the branch's monotonically increasing attempt, independent
    # of event ids, run boundaries and closed-event trimming. Never clear it on failure.
    receipt = step.event(
        "queue-readmission", **fields, outcome="uncertain", detail="Awaiting queue receipt"
    )
    step.lane.setdefault("readmitted", {})[branch] = entry["attempt"]
    entry.update(
        state=MERGE_QUEUED,
        readmission=receipt["id"],
        mergeQueue={
            "since": step.at,
            "queuedAt": step.at,
            "queue": True,
            "removedBefore": before.removed_at,
        },
    )
    step.state["queue"].insert(0, entry)
    step.factory.store.checkpoint(step.state)
    try:
        step.world.github.enqueue_pr(pr, head, allowed_closes=entry["issues"])
    except WorldError as exc:
        # NOT_FOUND, for example, can come from the post-enqueue status read.
        if isinstance(exc, GatewayError) and exc.code in _PRE_WRITE:
            step.state["queue"].remove(entry)
            receipt.update(outcome="refused", detail=str(exc))
            return receipt
        receipt["sendError"] = str(exc)
    reconcile(step)
    return receipt


def reconcile(step: Step) -> dict[str, Any] | None:
    """Only observe an in-flight send, including a crash between checkpoint and send."""
    entry = step.in_merge_step()
    if not entry or not entry.get("readmission"):
        return None
    receipt: dict[str, Any] = next(
        e for e in step.state["events"] if e["id"] == entry["readmission"]
    )
    try:
        after = step.world.github.merge_progress(entry["pr"])
    except WorldError as exc:
        receipt["detail"] = f"Queue status unavailable: {exc}"
        return receipt
    moved = _SHA.fullmatch(after.head or "") and after.head != entry["pushedHead"]
    if after.state == "CLOSED" or (
        moved and after.state in ("OPEN", "MERGED") and not after.pending
    ):
        receipt.update(outcome="removed", detail="PR closed or moved off the requested head")
        step.state["queue"].remove(entry)
        return receipt
    if after.head != entry["pushedHead"]:
        receipt["detail"] = "Cannot reconcile a different head"
        return receipt
    if after.state == "MERGED" or (after.state == "OPEN" and after.queued):
        outcome = "merged" if after.state == "MERGED" else "queued"
        step.enter_queue(entry, after, entry["mergeQueue"]["removedBefore"])
        receipt.update(
            outcome=outcome, detail=f"PR {entry['pr']} {outcome}", position=after.position
        )
        for source in step.state["events"]:
            if source["id"] == receipt["sourceEvent"]:
                source.update(open=False, resolution={"by": receipt["id"], "at": step.at})
        cell = step.cell(entry["branch"])
        if cell:
            cell["state"] = "queued"
        entry.pop("readmission")
    elif (
        after.removed_at
        and after.removed_at != entry["mergeQueue"]["removedBefore"]
        and after.removal_reason.lower() != "merged"
        and not after.pending
    ):
        receipt.update(outcome="removed", detail="PR closed or left the queue again")
        step.state["queue"].remove(entry)
    else:
        receipt["detail"] = "Delivery uncertain. Waiting for queue, merge or a new removal"
    return receipt
