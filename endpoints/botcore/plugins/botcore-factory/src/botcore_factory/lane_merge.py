"""The merge step: serial, one pull request at a time, bound to the validated head.

When nothing is in the merge step, the first validated branch in queue order whose pass holds on
the current base moves to the head of the queue (merging past entries still queued, validating or
marked ``mainMoved`` unless it touches ``revalidate_paths`` behind an entry that reached
``lane.maxBaseReruns``, lushly-dev/afd#4817), has the body of its PR checked by the base's
``body_check`` (``body_check.py``; a refusal ejects as ``body-invalid``), is pushed (its validated
head, by commit, not whatever its slot holds now; with a lease on the head the lane last pushed
there, since the lane owns the branch), its PR opened with that body, and the adapter's
``required_check`` awaited on that head. Before the push and again before the merge the base is
read again: if it moved since the validation started, the
branch advances to it when main's move cannot touch what it validated, and is validated again
otherwise (``lane_advance``), unless its reruns reached ``lane.maxBaseReruns``: then the PR's
required check, run on the pull request's merge ref, stands in for the local validation. The merge
is bound to the validated head (``--match-head-commit``).
Nothing advances while coverage a gate-path merge owes has not passed.

While another entry holds the merge step (or ``gateOwed`` is set), waiting validated entries are
checked against main (``note_moved``) and marked ``mainMoved`` so ``start_validations`` refreshes
each once a slot is free, skipping refreshes that the merging entry's own changes would invalidate
again.

Asking GitHub to merge is not the merge. After asking, the lane reads what happened
(``merge_progress``): merged, and the branch lands as before; or, where the base takes merges only
through a merge queue, queued. There the lane asks with ``enqueue_pr`` (GraphQL
``enqueuePullRequest``, bound to the validated head), never the CLI's merge, which would set
auto-merge on a pull request whose checks had not finished. A queued branch waits at the front in
state ``merge-queued``, read again each step, until it is ``MERGED`` (it lands) or it left the
queue unmerged (it is ejected: ``ci-failed`` when the required check failed on the commit the
queue built for it, which counts toward ``cells.maxEjections`` as any failed check does;
``merge-failed`` otherwise, which does not). The queue is found in GitHub's answer, never in
configuration, so the same lane is right before and after a queue is turned on.

While a branch is in GitHub's queue:

- nothing behind it is pushed or merged: merges stay serial (validations go on in their slots);
- the base is not followed and nothing is pushed. GitHub locks the head branch of a queued
  pull request (a push is refused), and its queue rebuilds its commit on the base's new head and
  on whatever is queued ahead and runs the required check on exactly what lands, so a move of
  main needs no new validation here. ``lane-enqueue`` and ``lane-drop`` refuse the branch
  (``MERGE_QUEUED``) until it merged or left the queue;
- the wait is bounded by ``lane.checkTimeoutMinutes`` from when it was queued; past it the lane
  pauses (its own trouble) and the pull request stays in the queue;
- the lane host is not read again: the request was made while this machine was the host, and
  only reads follow;
- a stop or a crash loses nothing: the entry keeps its state, and the next step (or ``resume``)
  reads GitHub again.
"""

from __future__ import annotations

import contextlib
import inspect
import re
from collections.abc import Sequence
from typing import Any

from botcore_factory import experience, lane_attribution, lane_machine, loam_os
from botcore_factory.adapter import matches
from botcore_factory.body_check import (
    BODY_REFUSED,
    closing_keyword_reason,
    run_body_check,
    stray_closing_keyword,
)
from botcore_factory.cells import holding_seats
from botcore_factory.lane_advance import Advancing
from botcore_factory.lane_base import (
    AT_THE_FRONT,
    HEAD_MISMATCH,
    MERGE_QUEUED,
    NON_FAST_FORWARD,
    NOT_MERGEABLE,
    PR_REFUSED,
    REVIEW_SLOT,
    LaneTrouble,
    first_lines,
)
from botcore_factory.review_parts import (
    check_gateway_review_parts_support,
    parts_placeholder_body,
    resolve_entry_review_parts,
    sync_entry_review_parts,
    validate_review_parts,
)
from botcore_factory.world import LANE_HOST_VARIABLE, MergeProgress, WorldError

#: How long a pull request the lane asked GitHub to merge may show neither a merge, a queue
#: entry nor auto-merge before it is taken to have left the queue (GitHub's reads can trail
#: its writes).
QUEUE_GRACE_MINUTES = 2.0
#: How long a re-run of a body-edit-affected required check may still read as the old attempt's
#: ``cancelled`` (#3292) or ``failure`` (#3501) while GitHub cancels the older head's edit run
#: and creates the new attempt's check run.
RERUN_GRACE_MINUTES = 2.0
#: How long a pull request that left the queue must stay open before it is ejected. GitHub logs
#: a merge as a removal too, a second before the pull request reads as merged, so the first
#: read that finds the queue empty decides nothing. One whose removal says ``merged`` is never
#: ejected: still open after ``MERGED_SETTLE_MINUTES``, it is the lane's trouble.
QUEUE_SETTLE_MINUTES = 1.0
MERGED_SETTLE_MINUTES = 5.0
#: GitHub's word for a removal because the required check failed on the queue's commit.
FAILED_CHECKS = "failed_checks"
#: Bounded reconciliation interval (minutes) when CI wait is driven by gateway events (#3471).
STATUS_RECONCILE_MINUTES = 1.0
#: Lane-owned gateway cursor for owner comments, kept separate from the foreman's cursor.
OWNER_REPLIES_CONSUMER = "lane-owner-replies"
_CO_AUTHOR = re.compile(r"^[ \t]*co-authored-by[ \t]*:.*$", re.IGNORECASE | re.MULTILINE)
_UNSET: Any = object()


def _call_merge_op(op: Any, pr: int, head: str, allowed_closes: list[int]) -> None:
    """Pass ``allowed_closes`` to implementations that declare it (real/fixture GitHub), while
    staying compatible with 2-arg test doubles."""
    params = inspect.signature(op).parameters
    if "allowed_closes" in params or any(
        p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()
    ):
        op(pr, head, allowed_closes=allowed_closes)
    else:
        op(pr, head)


def flaky_note(steps: list[str]) -> str:
    """What a pull request says of the suites that passed only on their single retry."""
    names = ", ".join(f"`{step}`" for step in steps)
    return (
        f"It failed at first and passed only after a single retry: {names}. A flake to look "
        "into, not a clean pass: load on the lane host, or an order or dependency between "
        "suites, since a retry runs after every other suite (lushly-dev/afd#2997)."
    )


class Merging(Advancing):
    def advance_queue(self) -> None:
        """Move the one entry in the merge step on, or let the next one into it."""
        merging = self.in_merge_step()
        if merging is not None and merging["state"] == MERGE_QUEUED:
            self.await_queue(merging)  # Only reads: GitHub merges it, whatever the lane owes.
        elif self.lane.get("gateOwed"):
            pass  # A gate-path merge's coverage comes first.
        elif merging is not None:
            self.await_check(merging)
        else:
            self.merge_next()
        merging = self.in_merge_step()
        if not self.lane.get("stopRequested") and (
            merging is not None or self.lane.get("gateOwed")
        ):
            self.note_moved(merging)

    def in_merge_step(self) -> dict[str, Any] | None:
        """The entry whose pull request is open and on its way to a merge; nothing else is pushed
        until it lands, is ejected or must be validated again."""
        return next((e for e in self.state["queue"] if e.get("state") in AT_THE_FRONT), None)

    def merge_next(self) -> None:
        """Push the first validated entry, in queue order, whose pass holds on the base now. One
        main moved past is marked ``mainMoved`` for ``start_validations`` to refresh (even when
        ``would_strand`` keeps it from merging ahead yet), and neither it nor an entry still
        queued or validating holds up those behind it (lushly-dev/afd#4817)."""
        fetched = False
        for entry in list(self.state["queue"]):
            if entry.get("state") != "validated" or entry.get("mainMoved"):
                continue
            if not fetched:
                self.base_head(fresh=True)
                fetched = True
            if self.would_strand(entry):
                self.check_stale(entry, self.base_head())
                continue
            reason = self.settle_base(entry, fresh=False)
            if reason is None:
                self.push_and_open(entry)
                return
            entry["mainMoved"] = reason
            entry["baseSeen"] = self.base_head()

    def would_strand(self, entry: dict[str, Any]) -> bool:
        """Whether merging ``entry`` now could send an entry ahead of it back without end.

        Past ``lane.maxBaseReruns`` a move of main costs an entry no rerun, unless it touches a
        path its required check cannot stand in for. So an entry that changes one waits behind
        any entry that has spent its reruns; every other merge ahead of an entry is bounded by
        that limit."""
        queue = self.state["queue"]
        ahead = queue[: queue.index(entry)]
        return any(self.reruns_spent(other) for other in ahead) and self.needs_local_rerun(
            list(entry.get("changed") or [])
        )

    def _prepare_existing_pr(
        self,
        entry: dict[str, Any],
        cell: dict[str, Any],
        title: str,
        body: str,
        closes: list[int],
        parts: Sequence[str],
    ) -> tuple[bool, int | None]:
        """Update an already-open PR before pushing, syncing review parts first when needed."""
        branch = entry["branch"]
        needs_sync = (
            bool(parts) or bool(entry.get("hadReviewParts")) or bool(cell.get("hadReviewParts"))
        )
        existing_pr: int | None = None
        if needs_sync:
            if parts and not check_gateway_review_parts_support(self, entry):
                return False, None
            try:
                existing_pr = self.world.github.open_pr_number(branch, self.config.base_branch)
            except WorldError as exc:
                raise LaneTrouble(f"Checking for an open PR for {branch} failed: {exc}") from exc
            if existing_pr is None:
                return True, None
            if not parts and not check_gateway_review_parts_support(self, entry):
                return False, None
            if not self._sync_review_parts(entry, cell, existing_pr, parts):
                return False, None
        try:
            edited_pr = self.world.github.set_open_pr_body(
                branch, body, self.config.base_branch, title=title, closes=closes, ready=needs_sync
            )
        except WorldError as exc:
            if PR_REFUSED.search(str(exc)):
                self.eject(entry, "pr-failed", str(exc))
                return False, None
            raise LaneTrouble(f"Giving the open PR for {branch} its body failed: {exc}") from exc
        if needs_sync and edited_pr != existing_pr:
            raise LaneTrouble(
                f"Confirming PR {existing_pr} body update for {branch} failed (got {edited_pr})"
            )
        return True, edited_pr

    def _call_open_pr(
        self,
        entry: dict[str, Any],
        title: str,
        body: str,
        closes: list[int],
        *,
        draft: bool | None = None,
        action: str = "Opening the PR",
    ) -> int | None:
        branch = entry["branch"]
        kwargs: dict[str, Any] = {"draft": draft} if draft is not None else {}
        try:
            return self.world.github.open_pr(
                branch, title, body, self.config.base_branch, closes=closes, **kwargs
            )
        except WorldError as exc:
            if PR_REFUSED.search(str(exc)):
                self.eject(entry, "pr-failed", str(exc))
                return None
            raise LaneTrouble(f"{action} for {branch} failed: {exc}") from exc

    def _open_pr_after_push(
        self,
        entry: dict[str, Any],
        cell: dict[str, Any],
        title: str,
        body: str,
        closes: list[int],
        parts: Sequence[str],
        edited_pr: int | None,
    ) -> bool:
        """Open the PR (or finalize a newly opened multi-part draft PR after posting parts)."""
        branch, head = entry["branch"], entry["validatedHead"]
        if edited_pr is not None and parts:
            try:
                if self.world.github.open_pr_number(branch, self.config.base_branch) != edited_pr:
                    edited_pr = None
            except WorldError as exc:
                raise LaneTrouble(
                    f"Confirming open PR {edited_pr} for {branch} failed: {exc}"
                ) from exc
        is_new_multipart = edited_pr is None and bool(parts)
        initial_body = parts_placeholder_body(str(branch), len(parts)) if is_new_multipart else body
        opened = self._call_open_pr(
            entry, title, initial_body, closes, draft=True if is_new_multipart else None
        )
        if opened is None:
            return False
        entry["pr"] = opened
        if cell:
            cell.pop("prUnopened", None)
        if edited_pr is not None and parts and opened != edited_pr:
            raise LaneTrouble(
                f"PR for {branch} changed from {edited_pr} to {opened}; retrying reconciliation"
            )
        if is_new_multipart:
            if not self._sync_review_parts(entry, cell, opened, parts):
                return False
            final_pr = self._call_open_pr(
                entry, title, body, closes, draft=False, action="Publishing final PR body"
            )
            if final_pr is None:
                return False
            if final_pr != opened:
                raise LaneTrouble(
                    f"Final PR body for {branch} did not confirm PR {opened} (got {final_pr})"
                )
            entry["bodyEditedHead"] = head
            entry["bodyEditedAt"], entry["bodyEditPending"] = self.at, "failure"
        return True

    def _push_validated_head(
        self, entry: dict[str, Any], cell: dict[str, Any], edited_pr: int | None
    ) -> bool:
        branch, head = entry["branch"], entry["validatedHead"]
        if edited_pr is not None and entry.get("pushedHead") == head:
            return True
        lease = self._push_lease(branch, cell, edited_pr)
        use_machine = bool(entry.get("machineRun")) or lane_machine.is_machine_mode(self.config)
        if use_machine and not self._verify_machine_before_push(
            entry, cell, branch, head, lease=lease
        ):
            return False
        try:
            self.world.git.push_head(
                entry["path"],
                branch,
                head,
                lease,
                no_verify=use_machine and bool(self.config.machine_verify_record),
            )
        except WorldError as exc:
            if NON_FAST_FORWARD.search(str(exc)):
                self.eject(entry, "push-failed", str(exc))
                return False
            raise LaneTrouble(f"Pushing {branch} failed: {exc}") from exc
        if use_machine:
            # Slot is freed as the branch moves to merging: release its machine seat now.
            lane_machine.destroy_machine(self.world, entry, reason="pushed", force=True)
        return True

    def push_and_open(self, entry: dict[str, Any]) -> None:
        branch, head = entry["branch"], entry["validatedHead"]
        cell = self.cell(branch) or {}
        # The screens go in the body, which is composed and checked before the push; they need
        # only the validated checkout, and a head already captured is not captured again.
        self._capture_experience(entry)
        body = self.pr_body(entry)
        parts, parts_error = self.pr_review_parts(entry)
        if not self.body_accepted(entry, body, parts, parts_error):
            return
        title = entry.get("title") or branch
        closes = list(entry.get("issues", []))
        ok, edited_pr = self._prepare_existing_pr(entry, cell, title, body, closes, parts)
        if not ok:
            return
        reused_pushed = edited_pr is not None and entry.get("pushedHead") == head
        if not self._push_validated_head(entry, cell, edited_pr):
            return
        entry["pushedHead"] = head
        entry["checkBase"] = entry["base"]  # What the required check's merge ref holds at least.
        if edited_pr is not None:
            entry["bodyEditedHead"] = head
            if reused_pushed and parts:
                entry["bodyEditedAt"], entry["bodyEditPending"] = self.at, "failure"
            else:
                entry.pop("bodyEditedAt", None)
                entry.pop("bodyEditPending", None)
        else:
            for key in ("bodyEditedHead", "bodyEditedAt", "bodyEditPending"):
                entry.pop(key, None)
        for key in ("cancelledRerunHead", "cancelledRerunAt", "cancelledRerunPending"):
            entry.pop(key, None)
        if cell:
            cell["pushedHead"] = head
            if edited_pr is None:
                cell["prUnopened"] = True
        self._clear_dropped_pushed_head(branch)
        try:
            self.world.github.record_verification(head, True, self._verification_summary(entry))
        except WorldError as exc:
            raise LaneTrouble(
                f"Recording verification for {branch} at {head} failed: {exc}"
            ) from exc
        if not self._open_pr_after_push(entry, cell, title, body, closes, parts, edited_pr):
            return
        if entry.get("isUi"):
            experience.record_experience(
                self.state,
                self.lane.get("runId"),
                entry["pr"],
                branch,
                "open",
                entry.get("screenPairs") or [],
                base=entry.get("base"),
                head=entry.get("validatedHead"),
                error=entry.get("screensError"),
                store_root=self.factory.store.root,
                at=self.at,
            )
        entry["state"] = "merging"
        entry["checkSince"] = self.at
        # The entry in the merge step is first in the queue: repairs, priorities, coverage and
        # resume all count on it.
        queue = self.state["queue"]
        if entry in queue:
            past = [other["branch"] for other in queue[: queue.index(entry)]]
            if past:
                seen = list(entry.get("mergedPast") or [])
                entry["mergedPast"] = seen + [b for b in past if b not in seen]
                queue.remove(entry)
                queue.insert(0, entry)
                self.actions.append(f"{branch} merges past {', '.join(past)}")
        self.actions.append(f"opened PR {entry['pr']} for {branch} at {head}")
        if entry.get("flaky"):
            # The body is written once, so a PR a revalidation reuses would never show the
            # flake; a comment names it on every head it happened on (lushly-dev/afd#2997).
            try:
                self.world.github.comment_pr(
                    entry["pr"], f"Validated {head}. {flaky_note(entry['flaky'])}"
                )
            except WorldError as exc:
                self.actions.append(f"could not comment the flake on PR {entry['pr']}: {exc}")

    def _dropped_pushed_head(self, branch: str) -> str | None:
        saved = self.lane.get("pushedHeads")
        if isinstance(saved, dict):
            entry = saved.get(branch)
            if isinstance(entry, dict):
                head = entry.get("head")
                if isinstance(head, str) and head:
                    return head
            elif isinstance(entry, str) and entry:
                return entry
        return None

    def _clear_dropped_pushed_head(self, branch: str) -> None:
        saved = self.lane.get("pushedHeads")
        if isinstance(saved, dict) and branch in saved:
            saved.pop(branch, None)
            if not saved:
                self.lane.pop("pushedHeads", None)

    def _push_lease(self, branch: str, cell: dict[str, Any], edited_pr: int | None) -> str | None:
        """The commit SHA the lane expects ``refs/heads/<branch>`` to hold before pushing.

        With no open gateway PR (``edited_pr is None``), returns None—even for a live cell—so a
        closed PR whose remote branch was deleted is never refused ``HEAD_MOVED`` (and a closed PR
        whose branch remains takes the gateway's abandoned-PR path). When a gateway PR is open,
        uses the live cell's ``pushedHead`` if present; after ``lane-drop`` and re-register,
        prefers the lease saved on drop (so an external commit pushed onto that PR is refused
        ``HEAD_MOVED`` instead of overwritten) and falls back to the open PR's head when no local
        drop record remains (lushly-dev/afd#4864).
        """
        if edited_pr is None:
            if cell.get("prUnopened"):
                unopened_lease = cell.get("pushedHead")
                if isinstance(unopened_lease, str) and unopened_lease:
                    return unopened_lease
            return None
        lease = cell.get("pushedHead")
        if isinstance(lease, str) and lease:
            return lease
        saved = self._dropped_pushed_head(branch)
        if saved:
            return saved
        try:
            progress = self.world.github.merge_progress(edited_pr)
        except WorldError as exc:
            raise LaneTrouble(
                f"Reading open PR {edited_pr} for {branch} before push failed: {exc}"
            ) from exc
        return progress.head if progress.state == "OPEN" and progress.head else None

    def _verify_machine_before_push(
        self,
        entry: dict[str, Any],
        cell: dict[str, Any],
        branch: str,
        head: str,
        *,
        lease: Any = _UNSET,
    ) -> bool:
        """Run the two-part Loam OS verify-record check before hook-free push."""
        run_id = entry.get("machineRun")
        if not run_id:
            self.requeue(
                entry, "verify-missing", detail="No Loam OS run id recorded for validated branch"
            )
            return False
        host = lane_machine.require_host(self.world)
        expected_base = str(entry.get("validatedBase") or entry["base"])
        try:
            review_checkout = self.world.git.prepare_slot(REVIEW_SLOT, "", expected_base)
        except WorldError as exc:
            raise LaneTrouble(
                f"Preparing the review slot at {expected_base} for verify-record check failed: "
                f"{exc}"
            ) from exc
        resolved_lease = cell.get("pushedHead") if lease is _UNSET else lease
        try:
            verdict = loam_os.verify_machine_push(
                host,
                self.config,
                self.world.git,
                self.world.processes,
                loam_os.PushTarget(
                    run_id=str(run_id),
                    slot_path=entry["path"],
                    review_checkout=review_checkout,
                    branch=branch,
                    expected_head=head,
                    expected_tree=str(entry.get("tree") or ""),
                    expected_base=expected_base,
                    lease=resolved_lease,
                    prior_run=str(entry["carryRun"]) if entry.get("carryFrom") else None,
                    prior_head=str(entry["carryFrom"]) if entry.get("carryFrom") else None,
                ),
            )
        except WorldError as exc:
            if entry.get("carryFrom"):
                # The check could not read the carry (an older checker, a record it cannot
                # parse): validate again in full rather than pause the lane.
                entry.pop("anchor", None)
                self.requeue(entry, "verify-mismatch", detail=f"carried steps unchecked: {exc}")
                return False
            raise LaneTrouble(f"Verifying Loam OS run {run_id} before push failed: {exc}") from exc
        if verdict.ok:
            if entry.get("carryFrom"):
                entry["recordCheck"] = verdict.reason
            return True
        if entry.get("carryFrom"):
            # A rerun that carried steps whose record does not stand is the lane's to redo,
            # never the branch's failure: it validates again in full (lushly-dev/afd#4789).
            entry.pop("anchor", None)
            self.requeue(
                entry, "verify-mismatch", detail=f"carried steps refused: {verdict.reason}"
            )
            return False
        if verdict.action == "requeue":
            self.requeue(entry, "verify-mismatch", detail=verdict.reason)
        else:
            self.eject(
                entry,
                "final-failed",
                verdict.reason,
                entry.get("logPath"),
                machine_run=str(run_id),
                diagnostic=verdict.reason,
            )
        return False

    def _capture_experience(self, entry: dict[str, Any]) -> None:
        """Capture before-and-after screens for UI branches; a failure is reported, never fatal."""
        head = entry.get("validatedHead")
        if entry.get("screensHead") == head and "isUi" in entry:
            return
        ui = experience.is_ui_change(self.factory, entry)
        if ui is None:
            # Transient GitHub read error while checking needs:ux: do not cache False.
            self.actions.append(
                f"could not read issue labels for {entry['branch']}; will retry UI check"
            )
            return
        entry["isUi"] = ui
        entry["screensHead"] = head
        if not ui:
            return
        pairs, err = experience.capture_screens(self.factory, entry, self.lane.get("runId"))
        entry["screenPairs"] = pairs
        if err:
            entry["screensError"] = err
            self.actions.append(f"screens failed for {entry['branch']} (non-fatal): {err}")
        else:
            entry.pop("screensError", None)
            if pairs:
                self.actions.append(f"captured {len(pairs)} screen pair(s) for {entry['branch']}")

    def _sync_review_parts(
        self, entry: dict[str, Any], cell: dict[str, Any], pr: int, parts: Sequence[str]
    ) -> bool:
        return sync_entry_review_parts(self, entry, cell, pr, parts)

    def pr_review_parts(self, entry: dict[str, Any]) -> tuple[list[str], str | None]:
        """Resolve ordered ``afd-findings-part`` comment texts for ``entry``, or an error."""
        return resolve_entry_review_parts(
            entry, self.cell(entry["branch"]) or {}, self.world.git.read_file
        )

    def body_accepted(
        self,
        entry: dict[str, Any],
        body: str,
        parts: Sequence[str] = (),
        parts_error: str | None = None,
    ) -> bool:
        """Whether the base's ``body_check`` accepts the body (and ordered review ``parts``) the
        lane is about to post.

        ``lane-enqueue`` ran the cell's own copy on its body file; this check binds, as the
        review's does (lushly-dev/afd#1308): it runs from the ``review`` slot, a clean checkout
        of the base, on the whole body as composed, before anything is pushed. A refusal (exit
        ``BODY_REFUSED``) ejects as ``body-invalid``, the branch's own failure; any other failure
        of the check is the lane's trouble, so a check broken on the base pauses the lane rather
        than ejecting every branch. No ``body_check`` checks nothing but the gateway's
        closing-keyword rule and part-set structure, which eject as ``body-invalid`` too."""
        keyword = stray_closing_keyword(body, list(entry.get("issues", [])))
        pre_err = (
            parts_error
            or (closing_keyword_reason(keyword) if keyword is not None else None)
            or (validate_review_parts(parts) if parts else None)
        )
        if pre_err is not None:
            self.eject(entry, "body-invalid", pre_err)
            return False
        command = self.config.body_check
        if not command:
            return True
        try:
            checkout = self.world.git.prepare_slot(REVIEW_SLOT, "", entry["base"])
        except WorldError as exc:
            raise LaneTrouble(
                f"Preparing the review slot at {entry['base']} for the body check failed: {exc}"
            ) from exc
        node = self.base_node_path(checkout, f"checking the pull request body of {entry['branch']}")
        try:
            done = run_body_check(
                self.world.processes, command, body, checkout, parts=parts, node_path=node
            )
        except WorldError as exc:
            raise LaneTrouble(
                f"Checking the pull request body of {entry['branch']} failed: {exc}"
            ) from exc
        output = done.stderr + "\n" + done.stdout
        if done.returncode == BODY_REFUSED:
            self.eject(entry, "body-invalid", output)
            return False
        if done.returncode != 0:
            raise LaneTrouble(
                f"The body check failed for {entry['branch']} (exit {done.returncode}): "
                f"{(first_lines(output) or ['no output'])[0]}"
            )
        return True

    def _verification_summary(self, entry: dict[str, Any]) -> str:
        command = " ".join(lane_machine.validation_command(self, entry))
        verified = (
            f"`{command}` passed on {entry['validatedHead']} "
            f"(base {entry.get('validatedBase', entry['base'])}, tree {entry.get('tree')})."
        )
        if entry.get("carryFrom"):
            verified += (
                f" Main moved after the full validation passed on {entry['carryFrom']}, so this"
                " rerun ran again what the files changed since then reach and could carry the"
                " other steps from that pass. The push's verify-record check read: "
                f"{entry.get('recordCheck') or 'nothing'}."
            )
        if entry.get("flaky"):
            verified += f" {flaky_note(entry['flaky'])}"
        if entry.get("checkStandsIn"):
            verified += (
                f" Main moved under it {entry.get('baseReruns', 0)} times while it was validated "
                f"again, so it advanced to base {entry['base']} without a new local validation: "
                f"`{self.config.required_check}` on this pull request's merge ref stands in "
                "(`lane.maxBaseReruns`), and main's checks are watched after the merge."
            )
        elif entry.get("validatedBase"):
            verified += (
                f" Advanced to base {entry['base']} without a new validation: main's changes "
                "touched none of its units or shared inputs."
            )
        return verified

    def pr_body(self, entry: dict[str, Any]) -> str:
        cell = self.cell(entry["branch"]) or {}
        text = ""
        if entry.get("bodyText") is not None:
            text = str(entry["bodyText"])
        elif cell.get("bodyText") is not None:
            text = str(cell["bodyText"])
        elif cell.get("worktree") and entry.get("bodyFile"):
            text = self.world.git.read_file(cell["worktree"], entry["bodyFile"]) or ""
        closes = "\n".join(f"Closes #{n}" for n in entry.get("issues", []))
        verified = self._verification_summary(entry)
        screens_md = experience.format_screens_section(entry)
        extra = f"\n{screens_md}" if screens_md else ""
        return f"{text.strip()}\n\n{closes}\n\n## Verification\n\n{verified}\n{extra}".lstrip()

    def _gateway_events(
        self,
        consumer: str,
        kinds: tuple[str, ...],
        *,
        peek: bool = False,
        ack_ids: Sequence[str] | None = None,
        target: str | None = None,
    ) -> list[dict[str, Any]]:
        reader = getattr(self.world.github, "gateway_events", None)
        if not callable(reader):
            return []
        kwargs: dict[str, Any] = {"timeout_ms": 0}
        if peek:
            kwargs["peek"] = True
        if ack_ids:
            kwargs["ack_ids"] = list(ack_ids)
        if target:
            kwargs["target"] = target
        raw = reader(consumer, kinds, **kwargs)
        return [e for e in raw if isinstance(e, dict)] if isinstance(raw, list) else []

    def _poll_pr_events(self, pr: int, kinds: tuple[str, ...]) -> list[dict[str, Any]]:
        target = f"pr#{pr}"
        try:
            raw = self._gateway_events(f"lane-pr-{pr}", kinds, target=target)
        except WorldError as exc:
            raise LaneTrouble(f"Reading gateway events for PR {pr} failed: {exc}") from exc
        return [ev for ev in raw if ev.get("target") == target]

    def _should_read_status(
        self, container: dict[str, Any], pr_events: list[dict[str, Any]]
    ) -> bool:
        if not bool(getattr(self.world.github, "has_gateway_events", False)):
            return True
        if pr_events:
            return True
        last = container.get("lastStatusCheckAt")
        if not last:
            return True
        return self.minutes(last) >= STATUS_RECONCILE_MINUTES

    @staticmethod
    def _matching_stall(
        pr_events: list[dict[str, Any]], pr: int, active_head: str, check: str
    ) -> dict[str, Any] | None:
        expected_id = f"checks-stalled:{pr}:{active_head}"
        for ev in pr_events:
            if ev.get("kind") != "checks-stalled" or ev.get("target") != f"pr#{pr}":
                continue
            raw_detail = ev.get("detail")
            detail: dict[str, Any] = raw_detail if isinstance(raw_detail, dict) else {}
            ev_check = detail.get("name")
            if isinstance(ev_check, str) and ev_check and check and ev_check != check:
                continue
            ev_id = str(ev.get("id") or "")
            ev_head = str(detail.get("head") or "")
            if ev_id == expected_id or (ev_head and ev_head == active_head):
                return detail
        return None

    @staticmethod
    def _stall_reason(check: str, pr: int, branch: str, detail: dict[str, Any] | None) -> str:
        parts: list[str] = []
        if isinstance(detail, dict):
            mins = detail.get("stalledMinutes")
            if isinstance(mins, (int, float)) and not isinstance(mins, bool):
                parts.append(f"queued {int(mins)}m without a runner")
            cause = detail.get("cause")
            if isinstance(cause, str) and cause.strip():
                parts.append(cause.strip())
        why = f" ({'; '.join(parts)})" if parts else ""
        return (
            f"{check} on PR {pr} is stalled{why}; paused without ejecting {branch} "
            "(resume with lane-resume once GitHub Actions recovers)"
        )

    def poll_owner_replies(self) -> None:
        """Surface gateway ``owner-commented`` events as a coalesced ``owner-replied`` lane event
        (G3, #3471). Uses a dedicated lane cursor with post-commit acknowledgment so it never
        steals ``foreman``'s cursor or loses replies across crashes, runs even while paused, and
        marks ``gatewayWakes: true`` when the gateway's own coalesced webhook owns waking."""
        if not callable(getattr(self.world.github, "gateway_events", None)):
            return
        try:
            found = self._gateway_events(OWNER_REPLIES_CONSUMER, ("owner-commented",), peek=True)
        except WorldError as exc:
            self.actions.append(f"could not read owner-commented gateway events: {exc}")
            return
        if not found:
            return
        seen_list: list[str] = list(self.lane.get("seenGatewayEvents") or [])
        seen = set(seen_list) | {
            str(e["gatewayEventId"])
            for e in self.state["events"]
            if e.get("gatewayEventId") is not None
        }
        acked_ids: list[str] = []
        fresh: list[dict[str, Any]] = []
        for ev in found:
            if ev.get("kind") != "owner-commented":
                continue
            ev_id = str(ev.get("id") or "")
            if not ev_id:
                continue
            acked_ids.append(ev_id)
            if ev_id not in seen:
                seen.add(ev_id)
                seen_list.append(ev_id)
                fresh.append(ev)
        if acked_ids:
            pending_acks: list[tuple[str, tuple[str, ...], list[str]]] = getattr(
                self, "_pending_gateway_acks", []
            )
            pending_acks.append((OWNER_REPLIES_CONSUMER, ("owner-commented",), acked_ids))
            self._pending_gateway_acks = pending_acks
        if not fresh:
            return
        self.lane["seenGatewayEvents"] = seen_list[-200:]
        wake_fn = getattr(self.world.github, "gateway_wake_active", None)
        gateway_wakes = bool(wake_fn()) if callable(wake_fn) else False
        targets = list(
            dict.fromkeys(str(ev.get("target") or "") for ev in fresh if ev.get("target"))
        )
        target = targets[0] if len(targets) == 1 else (", ".join(targets[:3]) or None)
        last_id = str(fresh[-1]["id"])
        shared = any(bool(ev.get("sharedAccount", True)) for ev in fresh)
        existing = next(
            (
                e
                for e in self.state["events"]
                if e.get("open")
                and e.get("type") == "owner-replied"
                and not (e.get("deliveredTo") or [])
                and not (e.get("webhook") or {}).get("postedAt")
                and bool(e.get("gatewayWakes")) == gateway_wakes
            ),
            None,
        )
        if existing is not None:
            total = int(existing.get("count") or 1) + len(fresh)
            existing["count"] = total
            existing["gatewayEventId"] = last_id
            if target:
                existing["target"] = target
            if gateway_wakes:
                existing["gatewayWakes"] = True
            existing["detail"] = (
                f"Owner account commented ({total} comments; latest {target or last_id}; "
                "shared account until G5: read comments before acting)"
            )
            self.actions.append(f"owner-replied coalesced ({total} total)")
            return
        count = len(fresh)
        detail = (
            f"Owner account commented on {target} "
            "(shared account until G5: read comment before acting)"
            if count == 1 and target
            else (
                f"Owner account commented ({count} comments; latest {target or last_id}; "
                "shared account until G5: read comments before acting)"
            )
        )
        extra: dict[str, Any] = {
            "target": target,
            "sharedAccount": shared,
            "gatewayEventId": last_id,
            "count": count,
            "detail": detail,
        }
        if gateway_wakes:
            extra["gatewayWakes"] = True
        self.event("owner-replied", **extra)
        self.actions.append(f"owner-replied on {target or last_id} ({count})")

    def _raise_if_stalled(
        self,
        entry: dict[str, Any],
        pr: int,
        active_head: str,
        check: str,
        pr_events: list[dict[str, Any]],
        *,
        queue: bool = False,
    ) -> None:
        stall_detail = self._matching_stall(pr_events, pr, active_head, check)
        if stall_detail is None:
            return
        if queue:
            entry["mergeQueue"]["since"] = self.at
        else:
            entry["checkSince"] = self.at
        raise LaneTrouble(self._stall_reason(check, pr, entry["branch"], stall_detail))

    def await_check(self, entry: dict[str, Any]) -> None:
        github, pr, head = self.world.github, entry["pr"], entry["pushedHead"]
        check = self.config.required_check
        if not check:
            raise LaneTrouble(
                "The repository adapter names no required_check: the lane merges only behind one"
            )
        pr_events = self._poll_pr_events(
            pr, ("pr-merged", "checks-passed", "checks-failed", "checks-stalled")
        )
        if not self._should_read_status(entry, pr_events):
            limit = self.dial("lane.checkTimeoutMinutes")
            if self.minutes(entry.get("checkSince")) > limit:
                entry["checkSince"] = self.at  # A fresh wait after lane-resume.
                raise LaneTrouble(
                    f"{check} on PR {pr} has not finished in {limit} minutes; the PR is left open"
                )
            return
        entry["lastStatusCheckAt"] = self.at
        try:
            progress = github.merge_progress(pr)
            status = github.check_status(pr, check, head)
        except WorldError as exc:
            raise LaneTrouble(f"Reading PR {pr} failed: {exc}") from exc
        if progress.state == "MERGED":
            self.land(entry, without_check=status != "success", merged_head=progress.head)
            return
        if progress.state == "CLOSED":
            self.eject(entry, "pr-closed", f"PR {pr} was closed without merging")
            return
        if progress.removal_reason.strip().lower() == "merged":
            self.enter_queue(entry, progress, "")
            entry["mergeQueue"]["queue"] = True
            return
        if progress.queued:
            self.same_head(entry, progress)
            if not self._closing_refs_accepted(entry, progress, dequeue=True):
                return
            self.enter_queue(entry, progress, progress.removed_at)
            self._raise_if_stalled(
                entry, pr, progress.group_head or head, check, pr_events, queue=True
            )
            return
        pending_status = self._clear_pending_grace(entry, status)
        stall_detail = self._matching_stall(pr_events, pr, head, check)
        if status == "stalled" or stall_detail is not None:
            entry["checkSince"] = self.at  # Fresh wait after lane-resume.
            if stall_detail is None:
                detail_fn = getattr(github, "check_stall_detail", None)
                stall_detail = detail_fn(pr, head) if callable(detail_fn) else None
            raise LaneTrouble(self._stall_reason(check, pr, entry["branch"], stall_detail))
        if status == "failure":
            self._handle_failed_check(entry, pr, check, head, pending_status)
            return
        if status == "cancelled":
            self._handle_cancelled_check(entry, pr, check, head, pending_status)
            return
        if status != "success":
            limit = self.dial("lane.checkTimeoutMinutes")
            if self.minutes(entry.get("checkSince")) > limit:
                entry["checkSince"] = self.at  # A fresh wait after lane-resume.
                raise LaneTrouble(
                    f"{check} on PR {pr} has not finished in {limit} minutes; the PR is left open"
                )
            return
        if "isUi" not in entry:
            ui = experience.is_ui_change(self.factory, entry)
            if ui is None:
                return  # Wait for a clean label read rather than bypassing experience.hold.
            entry["isUi"] = ui
        if (
            entry.get("isUi")
            and self.dial("experience.hold")
            and entry.get("experienceAcceptedHead") != entry.get("pushedHead")
        ):
            self._hold_experience(entry)
            return
        self.merge(entry, progress)

    @staticmethod
    def _clear_pending_grace(entry: dict[str, Any], status: str) -> Any:
        pending_rerun = entry.get("cancelledRerunPending")
        pending_status = "cancelled" if pending_rerun is True else pending_rerun
        if pending_status and status != pending_status:
            entry.pop("cancelledRerunPending", None)
            pending_status = None
        if entry.get("bodyEditPending") and status != entry["bodyEditPending"]:
            entry.pop("bodyEditPending", None)
        return pending_status

    def _handle_failed_check(
        self,
        entry: dict[str, Any],
        pr: int,
        check: str,
        head: str,
        pending_status: Any,
    ) -> None:
        if (
            entry.get("bodyEditedHead") == head
            and entry.get("bodyEditPending") == "failure"
            and self.minutes(entry.get("bodyEditedAt")) <= RERUN_GRACE_MINUTES
        ):
            return
        entry.pop("bodyEditPending", None)
        if entry.get("bodyEditedHead") == head and entry.get("cancelledRerunHead") != head:
            try:
                reran = self.world.github.rerun_check_if_cancelled_siblings(pr, check, head)
            except WorldError as exc:
                entry["checkSince"] = self.at
                raise LaneTrouble(
                    f"{check} failed on PR {pr} after body edit; checking or re-running "
                    f"cancelled sibling workflows failed: {exc}"
                ) from exc
            if reran:
                entry["cancelledRerunHead"] = head
                entry["cancelledRerunAt"] = self.at
                entry["cancelledRerunPending"] = "failure"
                entry["checkSince"] = self.at
                self.actions.append(
                    f"re-ran cancelled sibling workflows and {check} on PR {pr} at {head} "
                    "after body edit"
                )
                return
        if (
            entry.get("cancelledRerunHead") == head
            and pending_status == "failure"
            and self.minutes(entry.get("cancelledRerunAt")) <= RERUN_GRACE_MINUTES
        ):
            return
        entry.pop("cancelledRerunPending", None)
        self.eject(entry, "ci-failed", f"{check} failed on PR {pr} at {head}")

    def _handle_cancelled_check(
        self,
        entry: dict[str, Any],
        pr: int,
        check: str,
        head: str,
        pending_status: Any,
    ) -> None:
        if entry.get("bodyEditedHead") == head and entry.get("cancelledRerunHead") != head:
            try:
                self.world.github.rerun_check(pr, check, head)
            except WorldError as exc:
                entry["checkSince"] = self.at
                raise LaneTrouble(
                    f"{check} was cancelled on PR {pr}; re-running it failed: {exc}"
                ) from exc
            entry["cancelledRerunHead"] = head
            entry["cancelledRerunAt"] = self.at
            entry["cancelledRerunPending"] = "cancelled"
            entry["checkSince"] = self.at
            self.actions.append(f"re-ran cancelled {check} on PR {pr} at {head} after body edit")
            return
        if (
            entry.get("cancelledRerunHead") == head
            and pending_status == "cancelled"
            and self.minutes(entry.get("cancelledRerunAt")) <= RERUN_GRACE_MINUTES
        ):
            return
        entry["checkSince"] = self.at
        entry.pop("cancelledRerunPending", None)
        if entry.get("cancelledRerunHead") == head:
            raise LaneTrouble(
                f"{check} was cancelled on PR {pr} at {head} after the lane already re-ran it "
                "once; re-run it, then lane-resume"
            )
        raise LaneTrouble(f"{check} was cancelled on PR {pr}; re-run it, then lane-resume")

    def _hold_experience(self, entry: dict[str, Any]) -> None:
        """Hold a green UI PR for owner experience review (``experience.hold``)."""
        branch, pr = entry["branch"], entry["pr"]
        lane_machine.destroy_machine(self.world, entry, reason="experience-held", force=True)
        if entry in self.state["queue"]:
            self.state["queue"].remove(entry)
        entry["state"] = "held"
        entry["holdReason"] = experience.EXPERIENCE_HOLD
        entry["heldAt"] = self.at
        self.state["held"].append(entry)
        cell = self.cell(branch)
        if cell is not None:
            cell["state"] = "held"
        self.record(
            "held",
            branch=branch,
            attempt=entry["attempt"],
            holdReason=experience.EXPERIENCE_HOLD,
            detail=f"PR #{pr} awaits experience-accept or experience-reject",
        )
        experience.record_experience(
            self.state,
            self.lane.get("runId"),
            pr,
            branch,
            "held",
            entry.get("screenPairs") or [],
            base=entry.get("base"),
            head=entry.get("validatedHead"),
            error=entry.get("screensError"),
            store_root=self.factory.store.root,
            at=self.at,
        )
        self.actions.append(f"held {branch} (PR {pr}) for experience review")

    def _closing_refs_accepted(
        self, entry: dict[str, Any], before: MergeProgress, *, dequeue: bool = False
    ) -> bool:
        """Refuse hand-linked sidebar issues, cross-repository links, or truncated lists (#4682).
        When ``dequeue`` is True, dequeue the pull request before ejecting."""
        allowed = set(entry.get("issues", []))
        extra_closes = [n for n in before.closes if n not in allowed]
        if not (extra_closes or before.foreign_closes or before.closes_truncated):
            return True
        parts: list[str] = []
        if extra_closes:
            parts.append(", ".join(f"#{n}" for n in extra_closes))
        if before.foreign_closes:
            parts.append(", ".join(before.foreign_closes))
        if before.closes_truncated:
            parts.append("more than 20 linked closing references")
        pr = entry["pr"]
        if dequeue:
            try:
                self.world.github.dequeue_pr(pr, entry["pushedHead"])
            except WorldError as exc:
                raise LaneTrouble(
                    f"PR {pr} links unlisted closing reference(s) ({'; '.join(parts)}) "
                    f"and could not be dequeued: {exc}"
                ) from exc
        self.eject(
            entry,
            "body-invalid",
            f"PR {pr} links closing reference(s) not listed on the queue entry "
            f"({'; '.join(parts)}): unlink them from the pull request before merging",
        )
        return False

    def merge(self, entry: dict[str, Any], before: MergeProgress) -> None:
        pr, head = entry["pr"], entry["pushedHead"]
        if not self.follow_base(entry):
            return  # Never merge what main's move may have touched without validating it.
        if not self._closing_refs_accepted(entry, before):
            return
        host = self.world.github.get_variable(LANE_HOST_VARIABLE)
        me = self.world.machine.alias()
        if host not in self.world.machine.names():
            self.lane["stopRequested"] = "not-host"
            raise LaneTrouble(f"The lane host is {host}, not {me}: this lane merges nothing more")
        github = self.world.github
        allowed_closes = list(entry.get("issues", []))
        try:
            if before.queue_required:
                _call_merge_op(
                    github.enqueue_pr, pr, head, allowed_closes
                )  # Never auto-merge: the check passed on this head.
            elif entry.get("session") or (self.cell(entry["branch"]) or {}).get("session"):
                self.eject(
                    entry,
                    "merge-failed",
                    f"PR {pr} cannot be direct-merged for an interactive session: GitHub's "
                    "merge queue is required on the base branch",
                )
                return
            else:
                _call_merge_op(github.merge_pr, pr, head, allowed_closes)
        except WorldError as exc:
            if "UNLISTED_CLOSING_REF" in str(exc):
                self.eject(entry, "body-invalid", str(exc))
                return
            try:
                after = github.merge_progress(pr)
            except WorldError as again:
                raise LaneTrouble(f"Merging PR {pr} failed: {exc}; {again}") from again
            if after.state == "MERGED":  # It landed; only the answer was lost.
                self.land(entry, merged_head=after.head)
            elif after.queued:  # It was queued; only the answer was lost.
                # Auto-merge alone is never the lane's lost answer: neither request sets it,
                # so a refusal with someone's auto-merge on the pull request is a refusal.
                self.same_head(entry, after)
                self.enter_queue(entry, after, before.removed_at)
            elif HEAD_MISMATCH.search(str(exc)):
                self.eject(entry, "merge-failed", str(exc))
            elif NOT_MERGEABLE.search(str(exc)):
                if self.base_head(fresh=True) == entry["base"]:
                    self.eject(entry, "merge-failed", str(exc))
                else:  # Advanced, it merges again next step; otherwise it was requeued.
                    self.follow_base(entry)
            else:
                raise LaneTrouble(f"Merging PR {pr} failed: {exc}") from exc
            return
        # GitHub took the request. Whether that merged it is GitHub's to say: behind a merge
        # queue the pull request is queued and still open.
        try:
            after = github.merge_progress(pr)
        except WorldError as exc:
            # The request was taken and its outcome is unknown. The entry must not stay
            # ``merging``, or a later step would ask again for a head GitHub may by then have
            # let go: it waits as ``merge-queued`` and the next step reads what happened.
            self.actions.append(f"PR {pr} was asked for; reading it failed, read again: {exc}")
            after = MergeProgress(queue_required=before.queue_required)
        if after.state == "MERGED":
            self.land(entry, merged_head=after.head)
            return
        if after.state == "CLOSED":
            self.eject(entry, "pr-closed", f"PR {pr} was closed without merging")
            return
        self.enter_queue(entry, after, before.removed_at)

    def same_head(self, entry: dict[str, Any], progress: MergeProgress) -> None:
        """The lane's trouble when GitHub's queue holds the pull request at a head the lane did
        not validate: nothing of it is adopted, landed or ejected until a person has looked."""
        pr, head = entry["pr"], entry["pushedHead"]
        if progress.head and progress.head != head:
            raise LaneTrouble(
                f"PR {pr} is in the merge queue at {progress.head}, not at {head}, the head "
                "the lane validated: take it out of the queue on GitHub, then lane-resume"
            )

    def enter_queue(
        self, entry: dict[str, Any], progress: MergeProgress, removed_before: str
    ) -> None:
        """GitHub holds the merge request: wait for it at the front, in ``merge-queued``."""
        entry["state"] = MERGE_QUEUED
        entry["mergeQueue"] = {
            "since": self.at,  # The wait's limit counts from here; a lane-error resets it.
            "queuedAt": self.at,
            "removedBefore": removed_before,
        }
        if progress.queue_required:
            entry["mergeQueue"]["queue"] = True
        self.note_queue(entry, progress)
        where = "the merge queue" if progress.queued else "auto-merge, until the queue takes it"
        if not progress.pending:
            where = "GitHub, which shows no merge yet"
        self.actions.append(f"merge of {entry['branch']} (PR {entry['pr']}) waits in {where}")

    def note_queue(self, entry: dict[str, Any], progress: MergeProgress) -> None:
        """Keep what GitHub says of the queued request on the entry, for ``lane-status`` and
        for reading the queue's commit once it is gone."""
        waiting = entry["mergeQueue"]
        if progress.queued:
            waiting["seen"] = waiting["queue"] = True
            waiting["state"], waiting["position"] = progress.queue_state, progress.position
            if progress.group_head:
                waiting["groupHead"] = progress.group_head
            lane_attribution.snapshot_ahead(self, waiting, int(entry["pr"]), progress.group_head)
        elif progress.waiting:
            waiting["state"] = "AUTO_MERGE"

    def await_queue(self, entry: dict[str, Any]) -> None:
        """Read a queued merge again: land it, eject it, or go on waiting within the limit."""
        pr, waiting = entry["pr"], entry["mergeQueue"]
        pr_events = self._poll_pr_events(pr, ("pr-merged", "checks-stalled"))
        if not self._should_read_status(waiting, pr_events):
            limit = self.dial("lane.checkTimeoutMinutes")
            if self.minutes(waiting.get("since")) > limit:
                waiting["since"] = self.at
                raise LaneTrouble(
                    f"PR {pr} has waited in the merge queue for {limit} minutes; it is left "
                    "there: read the queue on GitHub, then lane-resume"
                )
            return
        waiting["lastStatusCheckAt"] = self.at
        try:
            progress = self.world.github.merge_progress(pr)
        except WorldError as exc:
            raise LaneTrouble(f"Reading PR {pr} in the merge queue failed: {exc}") from exc
        if progress.state == "MERGED":
            self.land(entry, merged_head=progress.head)
            return
        if progress.state == "CLOSED":
            self.eject(entry, "pr-closed", f"PR {pr} was closed without merging")
            return
        if progress.pending:
            waiting.pop("leftAt", None)
            if progress.queued:
                self.same_head(entry, progress)
            elif progress.head and progress.head != entry["pushedHead"]:
                # Only auto-merge holds it, and the branch moved: what would merge is not what
                # the lane validated.
                self.eject(
                    entry,
                    "merge-failed",
                    f"PR {pr}'s head moved to {progress.head} after the lane asked to merge "
                    f"{entry['pushedHead']}",
                )
                return
            if not self._closing_refs_accepted(entry, progress, dequeue=True):
                return
            self.note_queue(entry, progress)
            check = self.config.required_check or "required check"
            active_head = (
                progress.group_head
                if (progress.queued and progress.group_head)
                else str(entry["pushedHead"])
            )
            self._raise_if_stalled(entry, pr, active_head, check, pr_events, queue=True)
            if not progress.queued and self.check_failed(entry):
                return  # Auto-merge waits on a check that failed: GitHub will never queue it.
            limit = self.dial("lane.checkTimeoutMinutes")
            if self.minutes(waiting.get("since")) > limit:
                waiting["since"] = self.at  # A fresh wait after lane-resume.
                place = (
                    f"{waiting.get('state') or 'queued'}, position {waiting.get('position')}"
                    if progress.queued
                    else "auto-merge is set but the queue has not taken it"
                )
                raise LaneTrouble(
                    f"PR {pr} has waited in the merge queue for {limit} minutes ({place}); it "
                    "is left there: read the queue on GitHub, then lane-resume"
                )
            return
        removed = progress.removed_at != waiting.get("removedBefore")
        reason = progress.removal_reason.strip() if removed else ""
        fresh = self.minutes(waiting.get("since")) < QUEUE_GRACE_MINUTES
        if not removed and not waiting.get("seen") and fresh:
            return  # Asked a moment ago: GitHub may not show the request yet.
        if not waiting.get("leftAt"):
            waiting["leftAt"] = self.at  # Read again before deciding: a merge looks like this.
            return
        if reason.lower() == "merged":
            # GitHub says the queue merged it. It is never ejected on that word: past the
            # settle time the lane pauses and keeps the entry for whoever reads GitHub.
            if self.minutes(waiting["leftAt"]) > MERGED_SETTLE_MINUTES:
                waiting["leftAt"] = self.at
                raise LaneTrouble(
                    f"GitHub says the merge queue merged PR {pr}, but it has read as open for "
                    f"{MERGED_SETTLE_MINUTES:g} minutes since; nothing was landed or ejected: "
                    "read the pull request on GitHub, then lane-resume"
                )
            return
        if self.minutes(waiting["leftAt"]) < QUEUE_SETTLE_MINUTES:
            return
        commit = progress.removed_commit if removed else ""
        self.left_queue(entry, reason, commit or waiting.get("groupHead") or "")

    def check_failed(self, entry: dict[str, Any]) -> bool:
        """Eject an entry that waits on auto-merge once the required check failed on its head:
        GitHub keeps auto-merge set, and nothing else would ever end the wait."""
        pr, head, check = entry["pr"], entry["pushedHead"], self.config.required_check
        try:
            status = self.world.github.check_status(pr, check, head) if check else "missing"
        except WorldError as exc:
            raise LaneTrouble(f"Reading PR {pr} failed: {exc}") from exc
        if status != "failure":
            return False
        self.eject(entry, "ci-failed", f"{check} failed on PR {pr} at {head}")
        return True

    def left_queue(self, entry: dict[str, Any], reason: str, group: str) -> None:
        """The pull request is open and GitHub no longer holds a merge request for it.

        ``group`` is the commit the queue had built for it (the removal's own, else the queue
        entry's head as last read). When GitHub says the queue's checks failed
        (``failed_checks``), or the required check failed on that commit, the branch failed a
        check and is ejected as ``ci-failed``.
        A ``Co-authored-by:`` line in the commit the queue built is named: a rebasing queue keeps
        the branch's own message, a squashing one adds a line for every commit author who is not
        the pull request's, and a base that refuses co-authors fails the check for that alone,
        whatever the branch's code does. Otherwise the adapter's ``attribution`` hook, when set,
        may name another queued pull request as the one that broke it: that one is taken out
        and this entry queued again, once (``lane_attribution``). Anything else (a
        conflict in the queue, a person removing it, a reason GitHub does not give) is
        ``merge-failed``: GitHub refused the merge, and the branch may not need to change.
        """
        pr, check = entry["pr"], self.config.required_check
        github = self.world.github
        failed = reason.lower() == FAILED_CHECKS
        status, message = "missing", ""
        if group and check:
            try:
                status = github.check_status(pr, check, group)
                if failed or status == "failure":
                    message = github.commit_message(group)
            except WorldError as exc:
                raise LaneTrouble(
                    f"Reading the merge queue's commit {group} for PR {pr} failed: {exc}"
                ) from exc
        if failed or status == "failure":
            what = check if status == "failure" else "A check"
            where = f"on {group}, the commit the merge queue built for PR {pr}"
            detail = (
                f"{what} failed {where}"
                if group
                else (
                    f"The merge queue's checks failed for PR {pr}; the lane did not see its commit"
                )
            )
            reason = "" if failed else reason
            credited = [line.strip() for line in _CO_AUTHOR.findall(message)]
            if credited:
                detail += (
                    f": the commit the queue built carries `{credited[0]}`, which a check that "
                    "refuses co-authors fails. A rebasing queue lands the branch's own message; a "
                    "squashing one adds a line for each commit author who is not the pull "
                    "request's: take any such line out of the branch's commit messages, and "
                    "author every commit of the branch as the pull request's author"
                )
            elif reason:
                detail += f" ({reason})"
            if not entry.get("originalRun") and lane_attribution.attribute(
                self, entry, group, detail
            ):
                return
            self.eject(entry, "ci-failed", detail)
            return
        why = f": {reason}" if reason else "; GitHub gave no reason"
        self.eject(entry, "merge-failed", f"PR {pr} left the merge queue unmerged{why}")

    def land(
        self, entry: dict[str, Any], without_check: bool = False, merged_head: str = ""
    ) -> None:
        """Record the merge. ``merged_head`` is the pull request's head as GitHub gives it: when
        it is not the head the lane pushed (a person pushed and merged or queued it between two
        steps), what merged was never validated here, whatever the validated head's check
        says. The landing is then recorded with ``headMoved`` and ``mergedHead``, counted as
        merged without the check, and raised as ``merged-without-check``."""
        branch, pr = entry["branch"], entry["pr"]
        validated = entry.get("pushedHead")
        moved = bool(merged_head and validated and merged_head != validated)
        without_check = without_check or moved
        # Finalize gateway claims/labels idempotently BEFORE retiring the local entry so a
        # transient gateway outage keeps the retry record intact for the next tick or restart.
        try:
            self.world.github.finalize_merged_pr(pr, merged_head or validated or entry["head"])
        except WorldError as exc:
            raise LaneTrouble(
                f"Finalizing merged PR {pr} through the gateway failed: {exc}"
            ) from exc
        # Through a queue only if GitHub showed one: a read that trailed a direct merge also
        # waits a step in ``merge-queued``.
        waited = entry.get("mergeQueue") if (entry.get("mergeQueue") or {}).get("queue") else None
        # Main moved through a merge since any dequeue: the attribution hook may dequeue again.
        self.lane.pop("attributionDequeuedAt", None)
        self._delete_queue_ref_if_unchanged(branch, entry["head"])
        with contextlib.suppress(WorldError):
            self.world.git.delete_handoff_ejection(branch)
        lane_machine.destroy_machine(self.world, entry, reason="merged", force=True)
        # Its writers write nothing more for a landed branch; one left active lapses (#4365).
        with contextlib.suppress(WorldError):
            self.world.github.revoke_writers(branch)
        full = len(holding_seats(self.state)) >= self.dial("cells.max")
        self.state["queue"].remove(entry)
        self.record(
            "merged",
            branch=branch,
            attempt=entry["attempt"],
            pr=pr,
            withoutCheck=without_check,
            **({"headMoved": True, "mergedHead": merged_head} if moved else {}),
            **({"mergedPast": entry["mergedPast"]} if entry.get("mergedPast") else {}),
            advanced=bool(entry.get("advanced")),
            checkStoodIn=bool(entry.get("checkStandsIn")),
            **(
                {"checkBase": entry.get("checkBase"), "base": entry.get("base")}
                if entry.get("checkStandsIn")
                else {}
            ),
            **(
                {"mergeQueue": True, "queueMinutes": self.minutes(waited.get("queuedAt"))}
                if waited
                else {}
            ),
            **(
                {"testChanges": entry["testChanges"]}
                if entry.get("testChanges") is not None
                else {}
            ),
        )
        self.watch_unchecked(entry, pr)
        cell = self.cell(branch)
        ev_machine = (cell or {}).get("machine") or entry.get("machine")
        if cell is not None:
            self.state["cells"].remove(cell)
        self._clear_dropped_pushed_head(branch)
        through = ", through the merge queue" if waited else ""
        self.event("merged", branch=branch, machine=ev_machine, detail=f"PR {pr}{through}")
        if without_check:
            self.event(
                "merged-without-check",
                branch=branch,
                detail=(
                    f"PR {pr} merged at {merged_head}, not at {validated}, the head the lane "
                    "validated"
                    if moved
                    else f"PR {pr} merged without {self.config.required_check} green"
                ),
            )
        if full and not (cell or {}).get("session"):
            self.event("queue-room", detail=f"A seat is free: {branch} merged")
        self.lane["lastMergeAt"] = self.at
        run = self.current_run()
        if run is not None:
            run.setdefault("prs", []).append(
                {
                    "number": pr,
                    "branch": branch,
                    "route": (cell or {}).get("route"),
                    "plan": (cell or {}).get("plan"),
                }
            )
            if entry.get("isUi"):
                experience.record_experience(
                    self.state,
                    self.lane.get("runId"),
                    pr,
                    branch,
                    "merged",
                    entry.get("screenPairs") or [],
                    base=entry.get("base"),
                    head=entry.get("validatedHead"),
                    error=entry.get("screensError"),
                    store_root=self.factory.store.root,
                    at=self.at,
                )
        self.lane.setdefault("mergedSinceCoverage", []).append(pr)
        if any(matches(path, self.config.gate_paths) for path in entry.get("changed", [])):
            self.lane.setdefault("gateOwed", []).append(pr)
        self._base = None  # The base moved with the merge.
        self.lane.pop("waitingReadAt", None)
        self.actions.append(f"merged {branch} (PR {pr}){through}")
