"""A base that moved under a validated branch, and main after a merge that was not checked again.

Before a validated branch is pushed and again before it is merged, the base is read again. When
it moved, the lane reads what main changed since the branch's validated base and advances the
branch to the new base without validating it again only when all of these hold:

- none of main's new changes is a shared input (the adapter's ``shared_paths``, or ``gate_paths``
  not exempted by ``unshared_gate_paths``; ``shared_paths`` always wins, and when main's move
  touches a path exempted by ``unshared_gate_paths``, a waiting branch whose own diff touches
  ``shared_paths`` or ``gate_paths`` still validates again, lushly-dev/afd#4906);
- the validated head still merges onto the new base without a conflict (``git merge-tree``);
- the units main's changes affect and the units the branch's changes affect are disjoint (the
  adapter's ``units`` command names them; without it, a moved base is always validated again).
  The command runs in a clean checkout of the new base (the ``units`` slot), never in the lane
  host's own checkout, which may be dirty or at another commit (lushly-dev/afd#1354).

Otherwise the branch is validated again (``rerun``, ``main-moved``, with why in ``detail``). An
advance is a ``base-advanced`` record.

A branch whose changes affect every unit (a lockfile change) overlaps every move of main, and
when main moves about as often as a validation takes it would be validated again for ever
(lushly-dev/afd#1369). So after ``lane.maxBaseReruns`` main-moved reruns of one attempt (each of a
validation that passed), the next move needs no new local validation when the validated head
still merges onto the new base without a conflict and main's changes touch none of the adapter's
``revalidate_paths`` (lockfiles, dependency manifests, toolchain pins; ``gate_paths`` when it
names none): the branch advances (``base-advanced`` with ``reason`` ``rerun-limit``) and the PR's
``required_check``, which runs on the pull request's merge ref (the branch merged onto main, with
main's own workflows and gates), stands in for the local validation. A conflict, one of those
paths or changes that cannot be read are validated again as before.

The check runs on a main no older than the one at the push (``checkBase``). Past the limit, a
move of main after the push, while the check runs or after it passed, does not trigger it again:
the branch merges on that check, as any pull request here does (``main`` does not require an
up-to-date branch), and the record names ``checkBase``. Only the watch on main covers that move.

A rerun on a moved main need not run everything again (lushly-dev/afd#4789). In a Loam OS machine,
with the adapter's ``revalidate`` command, the requeue keeps the attempt's last full pass as its
``anchor`` (its validated head and machine run). The next validation runs ``revalidate`` with the
anchor's head and every file the new merged head differs from it in (``lane.py``), which runs
again what those files reach and carries the rest from the anchor's record. The push's
verify-record check binds the carried steps to that record (``loam_os.verify_machine_push``,
``--prior``). A refused or unreadable anchor drops it, and the branch validates in full.

A merge after either advance is watched on main (``uncheckedMerges``): when a check the adapter's
``main_checks`` selects fails on its merge commit, the lane pauses and raises ``main-broken``
naming the PRs merged without a local re-check.
"""

from __future__ import annotations

import json
from typing import Any

from botcore_factory import loam_os
from botcore_factory.adapter import check_selected, matches
from botcore_factory.lane_base import LaneTrouble, StepBase
from botcore_factory.world import WorldError

#: More of main's changes than this is validated again rather than mapped to units.
MAIN_CHANGES_LIMIT = 400
UNITS_TIMEOUT_SECONDS = 120
#: An anchor is carried from only this long after the rerun it was kept for: its record must be
#: under a day old at the push (scripts/verify-record.mjs), and a validation may take hours.
ANCHOR_MAX_MINUTES = 16 * 60
#: The lane slot the units command runs in, checked out at the base being compared.
UNITS_SLOT = "units"
#: How often main is read for validated entries that wait while another holds the merge step: the
#: lane steps every few seconds, and each read is a fetch.
WAITING_READ_MINUTES = 1.0
#: Main's checks are read as settled only this long after the merge, so a workflow GitHub
#: registers late is not missed.
SETTLE_MINUTES = 2.0


class Advancing(StepBase):
    def follow_base(self, entry: dict[str, Any]) -> bool:
        """Whether the entry in the merge step may go on at the base's head (``settle_base``).
        Otherwise it is requeued at the front and this is False."""
        reason = self.settle_base(entry)
        if reason is None:
            return True
        self.refresh(entry, reason, front=True)
        return False

    def refresh(self, entry: dict[str, Any], reason: str, *, front: bool) -> None:
        """Requeue a pass main moved past: a ``main-moved`` rerun, counted toward
        ``lane.maxBaseReruns`` wherever in the queue the entry is."""
        entry["baseReruns"] = int(entry.get("baseReruns", 0)) + 1  # Kept across the rerun.
        self.keep_anchor(entry)
        self.requeue(entry, "main-moved", front=front, detail=reason)

    def note_moved(self, merging: dict[str, Any] | None) -> None:
        """Mark the validated entries main moved past (``mainMoved``, why) while something else
        holds the merge step, so ``start_validations`` refreshes each once it has a slot for it
        (lushly-dev/afd#4817). Nothing advances here: that is decided when an entry merges.

        Main is read at most every ``WAITING_READ_MINUTES``, and an entry once per head of it. An
        entry whose pull request's check would stand in needs no rerun, and one that ``merging``'s
        own changes would send back again waits for that merge instead of running for nothing.
        """
        waiting = [
            entry
            for entry in self.state["queue"]
            if entry.get("state") == "validated" and not entry.get("mainMoved")
        ]
        read = self.lane.get("waitingReadAt")
        if not waiting or (read and self.minutes(read) < WAITING_READ_MINUTES):
            return
        self.lane["waitingReadAt"] = self.at
        try:
            new = self.base_head(fresh=True)
        except LaneTrouble as trouble:
            # Nothing here needs main now, so a failed read is tried again, never a pause.
            self.actions.append(f"could not read main for the waiting branches: {trouble}")
            return
        for entry in waiting:
            old = entry["base"]
            if new in (old, entry.get("baseSeen")):
                continue
            if merging is not None and self.would_wait_for_merge(entry, merging, old, new):
                continue
            self.check_stale(entry, new)

    def check_stale(self, entry: dict[str, Any], new: str) -> None:
        """Mark ``entry`` with ``mainMoved`` when ``new`` invalidates its pass and no required
        check stands in, without advancing or pushing it."""
        old = entry["base"]
        if new in (old, entry.get("baseSeen")):
            return
        reason = self.why_validate_again(entry, old, new)
        entry["baseSeen"] = new
        if reason is None or self.check_stands_in(entry, old, new):
            return
        entry["mainMoved"] = reason

    def would_wait_for_merge(
        self, entry: dict[str, Any], merging: dict[str, Any], old: str, new: str
    ) -> bool:
        """Whether ``merging``'s own merge would send ``entry`` back for another validation after
        this refresh finishes, making a refresh now wasted work until ``merging`` lands or
        leaves."""
        changed = list(merging.get("changed") or [])
        if int(entry.get("baseReruns", 0)) + 1 >= self.dial("lane.maxBaseReruns"):
            return self.needs_local_rerun(changed)
        if not self.config.units or len(changed) > MAIN_CHANGES_LIMIT:
            return True
        return bool(self.why_reached(entry, old, changed, new, other=merging))

    def settle_base(self, entry: dict[str, Any], *, fresh: bool = True) -> str | None:
        """None when the entry may go on at the base's head: it is where the entry was validated,
        or the entry advanced to it. Otherwise why it must be validated again."""
        new = self.base_head(fresh=fresh)
        old = entry["base"]
        if new == old:
            return None
        reason = self.why_validate_again(entry, old, new)
        guarded = reason is not None and self.check_stands_in(entry, old, new)
        if reason is not None and not guarded:
            return reason
        entry.setdefault("validatedBase", old)
        entry["base"] = new
        entry["advanced"] = int(entry.get("advanced", 0)) + 1
        fields = {"reason": "rerun-limit", "detail": reason} if guarded else {}
        if guarded:
            entry["checkStandsIn"] = True
            if entry.get("checkBase"):  # Already pushed: its check ran onto an older main.
                fields["checkBase"] = entry["checkBase"]
        self.record(
            "base-advanced",
            branch=entry["branch"],
            attempt=entry["attempt"],
            head=entry.get("validatedHead"),
            previous=old,
            base=new,
            **fields,
        )
        why = f" ({entry['baseReruns']} reruns; its required check stands in)" if guarded else ""
        self.actions.append(f"advanced {entry['branch']} to {new}{why}")
        return None

    def keep_anchor(self, entry: dict[str, Any]) -> None:
        """Keep the pass a main-moved rerun may carry steps from: this validation's, when it ran
        in full in a Loam OS machine. After a rerun that carried steps the anchor it carried from
        stays, so every carried step goes back to one full run; a rerun whose record shows it ran
        everything (a moved lockfile, say) is the new anchor."""
        if not self.config.revalidate_command:
            return
        run, head = entry.get("machineRun"), entry.get("validatedHead")
        if not run or not head:
            return
        if entry.get("carryFrom"):
            host = self.world.loam_os
            if host is None or not loam_os.full_record(host, str(run), str(head)):
                return
        anchor_base = entry.get("validatedBase") or entry.get("base")
        entry["anchor"] = {
            "attempt": entry["attempt"],
            "queuedHead": entry.get("head"),
            "head": head,
            **({"base": str(anchor_base)} if anchor_base else {}),
            "run": str(run),
            "at": self.at,
        }

    def carry(self, entry: dict[str, Any], head: str) -> dict[str, Any] | None:
        """The ``revalidate`` command for ``entry`` at ``head`` and what it carries from, or None
        for the full validation: no ``revalidate``, no anchor of this attempt and queued head,
        an anchor too old for its record to stand at the push, or more moved files than
        ``MAIN_CHANGES_LIMIT`` (lushly-dev/afd#4789). A rerun on a moved main only."""
        template = self.config.revalidate_command
        anchor = entry.get("anchor")
        if not template or not isinstance(anchor, dict):
            return None
        if anchor.get("attempt") != entry["attempt"] or anchor.get("queuedHead") != entry.get(
            "head"
        ):
            entry.pop("anchor", None)
            return None
        if self.minutes(anchor.get("at")) > ANCHOR_MAX_MINUTES:
            entry.pop("anchor", None)
            return None
        try:
            moved = self.world.git.diff_names(str(anchor["head"]), head)
        except WorldError:
            return None
        if len(moved) > MAIN_CHANGES_LIMIT:
            return None
        args: list[str] = []
        for part in template:
            if part == "{moved}":
                args.extend(moved)
            else:
                args.append(part.replace("{carry_from}", str(anchor["head"])))
        if len(args) > loam_os.MAX_STEP_ARGS or any(
            len(arg) > loam_os.MAX_STEP_ARG_CHARS for arg in args
        ):
            return None  # More than a Loam OS step takes: the full validation instead.
        anchor_base = anchor.get("base")
        env = {"BOTCORE_CARRY_BASE": str(anchor_base)} if anchor_base else None
        return {
            "args": args,
            "head": anchor["head"],
            "run": anchor["run"],
            "moved": len(moved),
            **({"env": env} if env else {}),
        }

    def check_stands_in(self, entry: dict[str, Any], old: str, new: str) -> bool:
        """Whether the PR's required check stands in for validating again on ``new``: the attempt
        reached ``lane.maxBaseReruns``, the validated head merges onto ``new`` cleanly, and main's
        changes touch none of the paths the check cannot stand in for.

        Those are the adapter's ``revalidate_paths`` (lockfiles, dependency manifests, toolchain
        pins such as ``.nvmrc``). Workflows and CI gate files may change: the check runs on the
        pull request's merge ref, so it runs main's new workflows and gates on the merged code.
        Without ``revalidate_paths``, every ``gate_paths`` change validates again, as before.
        """
        if not self.reruns_spent(entry):
            return False
        try:
            changed = self.world.git.diff_names(old, new)
            merged = self.world.git.merges_cleanly(entry["validatedHead"], new)
        except WorldError:
            return False
        return merged.clean and not self.needs_local_rerun(changed)

    def needs_local_rerun(self, changed: list[str]) -> bool:
        """Whether ``changed`` touches a path no required check stands in for: the adapter's
        ``revalidate_paths``, or its ``gate_paths`` without them."""
        refused = self.config.revalidate_paths
        if refused is None:
            refused = self.config.gate_paths
        return any(matches(path, refused) for path in changed)

    def reruns_spent(self, entry: dict[str, Any]) -> bool:
        """Whether the attempt reached ``lane.maxBaseReruns``."""
        return bool(int(entry.get("baseReruns", 0)) >= self.dial("lane.maxBaseReruns"))

    def why_validate_again(self, entry: dict[str, Any], old: str, new: str) -> str | None:
        """Why the move from ``old`` to ``new`` needs a new validation, or None when it does not."""
        if not self.config.units:
            return "the adapter names no units command"
        try:
            changed = self.world.git.diff_names(old, new)
        except WorldError as exc:
            return f"main's changes could not be read: {exc}"
        if len(changed) > MAIN_CHANGES_LIMIT:
            return f"main changed {len(changed)} files"
        shared = self.shared_inputs(changed)
        if shared:
            return f"main changed a shared input: {', '.join(shared[:5])}"
        try:
            merged = self.world.git.merges_cleanly(entry["validatedHead"], new)
        except WorldError as exc:
            return f"the merge onto {new} could not be computed: {exc}"
        if not merged.clean:
            return f"conflicts with {new}: {', '.join(merged.conflicts[:5])}"
        return self.why_reached(entry, old, changed, new)

    def shared_inputs(self, changed: list[str]) -> list[str]:
        return [
            path
            for path in changed
            if matches(path, self.config.shared_paths)
            or (
                matches(path, self.config.gate_paths)
                and not matches(path, self.config.unshared_gate_paths)
            )
        ]

    def unshared_gate_inputs(self, changed: list[str]) -> list[str]:
        """Paths in ``changed`` that are in ``gate_paths`` and exempted from shared inputs by
        ``unshared_gate_paths`` (excluding any path still matched by ``shared_paths``)."""
        if not self.config.unshared_gate_paths:
            return []
        return [
            path
            for path in changed
            if not matches(path, self.config.shared_paths)
            and matches(path, self.config.gate_paths)
            and matches(path, self.config.unshared_gate_paths)
        ]

    def why_reached(
        self,
        entry: dict[str, Any],
        old: str,
        changed: list[str],
        new: str,
        *,
        other: dict[str, Any] | None = None,
    ) -> str | None:
        """Why ``changed`` (main's move, or a merge about to land) reaches what the entry
        validated on ``old``, by shared inputs and units read at ``new``; None when it cannot."""
        if not changed:
            return None
        if not self.config.units:
            return "the adapter names no units command"
        shared = self.shared_inputs(changed)
        if shared:
            return f"a shared input changed: {', '.join(shared[:5])}"
        mine: list[str] | None = None
        validated_base = str(entry.get("validatedBase") or old)
        if self.unshared_gate_inputs(changed):
            # Read the branch's own diff independently of any cached ``units`` (a prior unrelated
            # move or an entry saved by older lane code may already have cached ``units``).
            try:
                mine = self.world.git.diff_names(validated_base, entry["validatedHead"])
            except WorldError as exc:
                return f"the branch's changes could not be read: {exc}"
            mine_shared = [
                path
                for path in mine
                if matches(path, self.config.shared_paths) or matches(path, self.config.gate_paths)
            ]
            if mine_shared:
                return f"the branch changed a shared input: {', '.join(mine_shared[:5])}"
        need_mine = "units" not in entry
        cached = other.get("units") if other is not None else None
        try:
            if need_mine or cached is None:
                checkout = self.world.git.prepare_slot(UNITS_SLOT, "", new)
                if need_mine:
                    # Both sides of a rename, from the base it was validated on (still ``old`` on
                    # the first advance; the units are kept for the next).
                    if mine is None:
                        mine = self.world.git.diff_names(validated_base, entry["validatedHead"])
                    entry["units"] = self.units(mine, checkout)
                if cached is None:
                    theirs = self.units(changed, checkout)
                    if other is not None:
                        other["units"] = theirs
                else:
                    theirs = list(cached)
            else:
                theirs = list(cached)
        except WorldError as exc:
            return f"the units could not be read: {exc}"
        mine_units = set(entry["units"])
        if mine_units and theirs and ("*" in mine_units or "*" in theirs):
            return "a change affects every unit"
        both = sorted(mine_units & set(theirs))
        if both:
            return f"main's changes affect its units: {', '.join(both[:5])}"
        return None

    def units(self, paths: list[str], checkout: str) -> list[str]:
        """The units ``paths`` affect, from the adapter's ``units`` command run in ``checkout``,
        the lane's clean ``units`` slot at the new base, so the mapping is the one the merged
        code carries."""
        if not paths:
            return []
        done = self.world.processes.run(
            [*(self.config.units or []), *paths],
            cwd=checkout,
            timeout=UNITS_TIMEOUT_SECONDS,
            label="units",
            path=self.base_node_path(checkout, "reading the units main's changes affect"),
        )
        if done.returncode != 0:
            raise WorldError(f"units exited {done.returncode}: {done.stderr.strip()[:200]}")
        try:
            found = json.loads(done.stdout)
        except ValueError as exc:
            raise WorldError("units printed something that is not JSON") from exc
        if not isinstance(found, list) or not all(isinstance(unit, str) for unit in found):
            raise WorldError("units must print a JSON list of unit names")
        return sorted(set(found))

    def watch_unchecked(self, entry: dict[str, Any], pr: int) -> None:
        """Watch main after a merge that advanced without a new validation."""
        if entry.get("advanced"):
            self.lane.setdefault("uncheckedMerges", []).append(
                {"pr": pr, "branch": entry["branch"], "mergedAt": self.at, "since": self.at}
            )

    def poll_unchecked(self) -> None:
        """Read main's checks on each unchecked merge's commit: a failure pauses the lane.

        While the lane is paused nothing here raises its own trouble, so a paused lane is not
        filled with ``lane-error`` events; a failure on main is still found and reported.
        """
        github = self.world.github
        paused = bool(self.lane.get("paused"))
        for item in list(self.lane.get("uncheckedMerges", [])):
            pr = item["pr"]
            try:
                if not item.get("commit"):
                    item["commit"] = github.merge_commit(pr)
                checks = github.commit_checks(item["commit"]) if item.get("commit") else {}
            except WorldError as exc:
                if paused:
                    return
                raise LaneTrouble(f"Reading main's checks after PR {pr} failed: {exc}") from exc
            selected = {
                name: state
                for name, state in checks.items()
                if check_selected(name, self.config.main_checks)
            }
            failed = sorted(name for name, state in selected.items() if state == "failure")
            if failed:
                self.main_red(item, failed)
                return
            settled = selected and "pending" not in selected.values()
            if settled and self.minutes(item["mergedAt"]) >= SETTLE_MINUTES:
                self.lane["uncheckedMerges"].remove(item)
                self.actions.append(f"main green after PR {pr}")
                continue
            limit = self.dial("lane.checkTimeoutMinutes")
            if self.minutes(item.get("since")) > limit and not paused:
                # Given up, never watched forever: whoever resumes the lane checks it.
                self.lane["uncheckedMerges"].remove(item)
                raise LaneTrouble(
                    f"main's checks on {item.get('commit') or 'the merge'} of PR {pr} (merged "
                    f"without a re-check) have not finished in {limit} minutes; the lane no "
                    "longer watches them: check them, then lane-resume"
                )

    def main_red(self, item: dict[str, Any], failed: list[str]) -> None:
        suspects = [other["pr"] for other in self.lane["uncheckedMerges"]]
        self.lane["uncheckedMerges"] = []  # Each is named here; none is watched twice.
        commit = str(item.get("commit"))[:12]
        detail = (
            f"{', '.join(failed)} failed on main at {commit} after PR {item['pr']}; merged "
            f"without a re-check: PRs {', '.join(map(str, suspects))}"
        )
        self.event(
            "main-broken",
            reason="unchecked-merge",
            detail=detail,
            lines=[detail],
            suspects=suspects,
        )
        self.lane["paused"] = True
        self.lane["pauseReason"] = f"main is broken: {detail}"
