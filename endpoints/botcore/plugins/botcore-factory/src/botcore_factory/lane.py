"""The lane's loop, one step at a time.

``step`` does everything that can be done now and returns: it never waits, so tests drive it with
a fixture world and a fake clock. Each step, in order:

1. polls running validations, the coverage run and main's checks after a merge that advanced
   past a moved base without a new validation (``lane_advance``), recording what finished;
2. queues held branches while the queue has room (``lane.queueMax``);
3. moves the merge step on (``lane_merge``): serial, one pull request at a time, bound to the
   validated head, after reading the base again (a move main's changes cannot touch advances the
   branch; any other marks it ``mainMoved`` to refresh once a slot is free, letting a validated,
   up-to-date branch behind a validating front merge past it while waiting passes refresh in
   parallel, lushly-dev/afd#4817); a front branch GitHub queued instead of merging (a merge queue)
   is read again until it merged or left the queue;
4. starts validations in free slots (``lane.slots``): the base's own review verifier first
   checks the cell's review of the queued head (``review_evidence``, run from the ``review``
   slot at the base, never the branch's copy: lushly-dev/afd#1308; with ``review_source =
   "gateway"``, the factory gateway's ``review-get`` record of the head instead; a refusal ejects
   as ``review-unverified``), then each slot checks the queued head out, merges the base's head in
   (a conflict ejects; it is never resolved, except that conflicts only in files the adapter's
   ``regenerate`` names are written again by its command and the merge committed:
   lushly-dev/afd#1410), folds the merged head into one commit of the branch's own on the base,
   with the same tree (``fold``: a rebase merge lands each of a branch's own commits and drops
   its merges, lushly-dev/afd#1809; a branch the fold refuses ejects as ``entry-invalid``), then
   runs one background job: the adapter's ``install`` (with a timeout) and ``validate``, on the
   Node the slot's ``.nvmrc`` names (missing, it ejects the branch as ``node-missing`` when the
   branch changed ``.nvmrc``, deleted it or left it blank, and is the lane's trouble when the
   ``.nvmrc`` is the base's own); free disk at the slots below ``host.minFreeDiskGb`` is the
   lane's trouble before any of it starts, so a full disk pauses the lane rather than ejecting a
   good branch, and so is a job that fails on a full disk anyway (``ENOSPC``): it is validated
   again once the lane resumes, and no ejection is counted (lushly-dev/afd#1641). Each slot's
   jobs build Rust under its own ``CARGO_TARGET_DIR`` (``host.buildDir``), removed when the slot
   takes another branch;
5. runs coverage on the base (``lane_coverage``);
6. says ``queue-empty`` when nothing is queued, held, active or owed, and makes a drained move.

A validated head is pushed by commit from its validation checkout, so a slot is free for the
next branch once the push finished. A validated branch behind the front gives its slot to a
front branch that needs one: its checkout moves aside with its validation (``slot-released``),
and the base checks at the front decide whether it runs again (lushly-dev/afd#1452). What
ejects a branch is in ``lane_base``. The lane never edits code.
"""

from __future__ import annotations

import contextlib
import hashlib
import re
import uuid
from typing import Any

from botcore.failures import failing_tests

from botcore_factory import (
    capacity,
    change_report,
    dials,
    handoff,
    job,
    lane_checkpoint,
    lane_machine,
    loam_os,
    queue,
)
from botcore_factory.adapter import matches
from botcore_factory.cells import (
    cell_plans,
    choose_plan,
    disk_short,
    holding_seats,
    read_plans,
    threads,
)
from botcore_factory.claims import format_time
from botcore_factory.events import emit, has_undelivered_eligibility_event, is_open
from botcore_factory.handoff_intake import waiting_branches
from botcore_factory.intake import dispatchable, read_backlog
from botcore_factory.lane_base import (
    BAD_REVISION,
    INFRASTRUCTURE,
    REVIEW_SLOT,
    VALIDATION_FIELDS,
    LaneTrouble,
    NodeUnavailable,
    first_lines,
    log_path,
    open_index,
    priority_index,
)
from botcore_factory.lane_coverage import NVMRC_BLANK, NVMRC_DELETED, Coverage
from botcore_factory.lane_merge import Merging
from botcore_factory.lane_readmission import reconcile
from botcore_factory.runtime import Factory, Refusal
from botcore_factory.state import StateLocked
from botcore_factory.validation_lock import parse_job_handle
from botcore_factory.verify_runs import RUN_ID_ENV
from botcore_factory.world import MergeOutcome, Plan, WorldError

__all__ = ["REVIEW_SLOT", "LaneTrouble", "Step", "first_lines", "log_path", "step"]

#: Seconds; the verifier only reads a record.
REVIEW_TIMEOUT = 120
#: Seconds a ``regenerate`` command may take.
REGENERATE_TIMEOUT = 300
#: The verifier's exit code for a refused review (``scripts/review-record.mjs``'s ``REFUSED``).
REVIEW_REFUSED = 3
#: Minimum seconds between non-transitioning backlog checks in ``check_plan_capacity``.
PLAN_CAPACITY_BACKLOG_INTERVAL_SECONDS = 60.0
_BACKLOG_CHECK_AT: dict[tuple[str, bool], Any] = {}


class Step(Merging, Coverage):
    def __init__(self, factory: Factory, state: dict[str, Any], *, poll_inbox: bool = True) -> None:
        super().__init__(factory, state)
        self._poll_inbox = poll_inbox
        self.machine_status: dict[str, Any] = {}
        self.failed = False
        self._pending_gateway_acks: list[tuple[str, tuple[str, ...], list[str]]] = []

    def run(self) -> list[str]:
        failed = False
        try:
            # Ingest owner replies even while paused so an owner answering a stall or lane-error
            # still wakes the foreman through lane-wait / lane-status (#3471).
            if self._poll_inbox and not self.lane.get("stopRequested"):
                self.poll_owner_replies()
            if self.factory.trunk_mode:
                if not self.lane.get("paused"):
                    if self._poll_inbox and not self.lane.get("stopRequested"):
                        handoff.ingest_inbox(self.factory, self.state, self.at, self.actions)
                    from botcore_factory.trunk_lane import step_trunk

                    step_trunk(self)
            else:
                self.poll_validations()
                lane_checkpoint.poll(self)
                self.poll_coverage()
                self.poll_unchecked()
                if not self.lane.get("paused"):
                    if self._poll_inbox and not self.lane.get("stopRequested"):
                        handoff.ingest_inbox(self.factory, self.state, self.at, self.actions)
                    self.queue_held()
                    self.advance_queue()
                    self.queue_held(prioritized_only=True)  # Room a merge freed.
                    self.sweep_kept()
                    if not self.lane.get("stopRequested"):
                        self.start_validations()
                        if not self.lane.get("checkpointBuild"):
                            self.start_coverage()
                            lane_checkpoint.start(self)
                    self.queue_empty()
        except LaneTrouble as trouble:
            failed = True
            self.trouble(str(trouble))
        except WorldError as exc:  # Anything else outside that failed is the lane's trouble too.
            failed = True
            self.trouble(f"{type(exc).__name__}: {exc}")
        self.failed = failed
        self._finish_host_lock(failed)
        if not failed:
            handoff.maybe_publish_status(self.factory, self.state, self.at)
        return self.actions

    def _finish_host_lock(self, failed: bool) -> None:
        """Reconcile active holds, withdraw unneeded waiter registrations and keep
        ``waitingOnHostLock`` deterministic (no ticking fields that would spam state.log)."""
        waiting = (
            not failed
            and not self.lane.get("paused")
            and not self.lane.get("stopRequested")
            and self._blocked_on_host_lock is not None
        )
        if waiting:
            self.lane["waitingOnHostLock"] = self._blocked_on_host_lock
        else:
            self.lane.pop("waitingOnHostLock", None)
        lock = self.world.validation_lock
        if lock is None:
            return
        active = [
            f"slot:{entry['slot']}"
            for entry in self.state["queue"]
            if entry.get("state") == "validating" and entry.get("slot")
        ]
        if self.lane.get("coverage") or self.lane.get("checkpointBuild"):
            active.append("coverage")

        def sync() -> None:
            repo, pid = self.world.github.repository(), self.host_lock_pid()
            lock.reconcile(repo, pid, active)
            if not waiting:
                lock.withdraw_waiter(repo, pid)

        if failed or self.lane.get("paused"):
            # Never mask an existing lane-error or spam new ones on every tick while paused.
            with contextlib.suppress(WorldError):
                sync()
            return
        try:
            sync()
        except WorldError as exc:
            self.lane.pop("waitingOnHostLock", None)
            self.trouble(f"{type(exc).__name__}: {exc}")

    def _sample_free_memory(self) -> float | None:
        """Read current free host memory in GiB, returning None on any platform read error."""
        try:
            return round(float(self.world.machine.free_memory_gb()), 2)
        except (WorldError, OSError, ValueError, KeyError, IndexError):
            return None

    def _host_busy(self) -> bool:
        """Whether work outside the lane runs on the host now (a GitHub Actions runner job), so a
        memory reading taken beside it would count that work too (lushly-dev/afd#4804). A failed
        read says no: the over-limit test in ``capacity`` still applies."""
        try:
            return self.world.machine.runner_jobs() > 0
        except (WorldError, OSError, ValueError, KeyError, IndexError):
            return False

    def _begin_memory_tracking(self, entry: dict[str, Any]) -> dict[str, Any]:
        """Record baseline host memory and flag any overlapping validations, coverage or runner
        jobs."""
        baseline_free = self._sample_free_memory()
        other_validating = [
            e for e in self.state["queue"] if e is not entry and e.get("state") == "validating"
        ]
        for other in other_validating:
            other["validationConcurrent"] = True
        concurrent = (
            bool(other_validating)
            or bool(self.lane.get("coverage") or self.lane.get("checkpointBuild"))
            or self._host_busy()
        )
        tracking: dict[str, Any] = {"validationConcurrent": concurrent}
        if baseline_free is not None:
            tracking["baselineFreeMemoryGb"] = baseline_free
            tracking["minFreeMemoryGb"] = baseline_free
        else:
            entry.pop("baselineFreeMemoryGb", None)
            entry.pop("minFreeMemoryGb", None)
        return tracking

    def _sample_validating_memory(self, validating: list[dict[str, Any]]) -> None:
        """Sample free host memory and flag overlapping validations, active base coverage or a
        runner job on the host."""
        if not validating:
            return
        # The /proc scan runs only while some run could still read the host alone.
        if (
            len(validating) > 1
            or bool(self.lane.get("coverage") or self.lane.get("checkpointBuild"))
            or (
                not all(item.get("validationConcurrent") for item in validating)
                and self._host_busy()
            )
        ):
            for item in validating:
                item["validationConcurrent"] = True
        free_mem = self._sample_free_memory()
        if free_mem is None:
            return
        for item in validating:
            if item.get("minFreeMemoryGb") is None or free_mem < float(item["minFreeMemoryGb"]):
                item["minFreeMemoryGb"] = free_mem

    @staticmethod
    def finish_memory_tracking(entry: dict[str, Any]) -> tuple[float, float] | None:
        """Compute solo ``(peakMemoryGb, availableMemoryGb)`` and pop transient tracking keys."""
        concurrent = bool(entry.pop("validationConcurrent", False))
        baseline = entry.pop("baselineFreeMemoryGb", None)
        minimum = entry.pop("minFreeMemoryGb", None)
        if concurrent or baseline is None or minimum is None:
            return None
        available = round(max(0.0, float(baseline)), 2)
        peak = round(max(0.0, float(baseline) - float(minimum)), 2)
        return peak, available

    def record_host_measurement(
        self,
        peak_memory_gb: float | None,
        available_memory_gb: float | None,
        *,
        machine_memory_gb: float | None = None,
        host_drop_gb: float | None = None,
    ) -> None:
        """Update local validation measurements and republish ``suggestedSlots`` on change: a
        solo slot process's peak, or a Loam OS machine's memory limit (``machine_memory_gb``) and,
        when it ran alone, how far host free memory fell (``host_drop_gb``)."""
        try:
            cores = self.world.machine.cores()
            memory_gb = round(float(self.world.machine.memory_gb()), 1)
        except (WorldError, OSError, ValueError, KeyError, IndexError) as exc:
            self.actions.append(f"host measurement skipped: {exc}")
            return
        suggested = capacity.update_measurement(
            self.lane,
            cores=cores,
            memory_gb=memory_gb,
            min_free_gb=float(self.dial("host.minFreeGb")),
            peak_memory_gb=peak_memory_gb,
            available_memory_gb=available_memory_gb,
            machine_memory_gb=machine_memory_gb,
            host_drop_gb=host_drop_gb,
            at=self.at,
        )
        self._slots_ceiling = None
        configured_slots = self.dial("lane.slots")
        if suggested < configured_slots:
            self.actions.append(
                f"lane.slots ({configured_slots}) exceeds measured suggestedSlots ({suggested})"
            )
        try:
            outcome = capacity.publish_measurement(
                self.factory, suggested, cores=cores, memory_gb=memory_gb
            )
        except WorldError as exc:
            self.actions.append(f"host measurement not published yet: {exc}")
            return
        if outcome == "published":
            self.actions.append(f"measured host capacity: suggestedSlots={suggested}")
        elif outcome == "no-record":
            self.actions.append(
                "host measurement not published yet: no readiness record for this host"
            )

    def poll_validations(self) -> None:
        validating = [e for e in self.state["queue"] if e.get("state") == "validating"]
        # Machine runs are sampled too: their host reading is what a solo run's available
        # memory and overhead come from (lushly-dev/afd#4716).
        self._sample_validating_memory(validating)
        # In reverse, so entries a restart sends to the front keep their order there.
        for entry in reversed(validating):
            if entry.get("machineRun"):
                lane_machine.poll_validation(self, entry)
                continue
            try:
                done = self.world.processes.poll(entry["run"])
            except WorldError:
                self.requeue(entry, "restart")
                continue
            if done is None:
                continue
            output = done.stdout + "\n" + done.stderr
            full = done.disk_full if done.returncode != 0 else None
            if full is not None and not entry.get("diskFull"):
                # The host's trouble, not the branch's: pause, and count no ejection. Once per
                # attempt: a branch whose own failure says so (a test that fills a disk) is
                # ejected the next time, as any failure is, rather than pause the lane for ever.
                entry["diskFull"] = full
                self.requeue(entry, "disk-full", detail=full)
                raise LaneTrouble(
                    f"Validating {entry['branch']} ran out of disk: {full}. Free disk where the "
                    "lane's slots build (or point host.buildDir at a data volume), then "
                    "lane-resume; the branch validates again"
                )
            if done.returncode != 0 and done.step == "install":
                failed = job.failure(output) or {}
                # Job metadata names timedOut even when false. Search only the tool's
                # diagnostics, and read the structured boolean for a real job timeout.
                diagnostic = "\n".join(
                    line for line in output.splitlines() if not line.startswith(job.MARKER)
                )
                if failed.get("timedOut") is True or INFRASTRUCTURE.search(diagnostic):
                    self.requeue(entry, "restart")
                    raise LaneTrouble(
                        f"Installing for {entry['branch']} failed on the lane's side: "
                        f"{(first_lines(output) or ['no output'])[0]}"
                    )
                self.eject(entry, "entry-invalid", output, entry.get("logPath"))
                continue
            passed = done.returncode == 0
            memory_sample = self.finish_memory_tracking(entry)
            peak_memory_gb = memory_sample[0] if memory_sample is not None else None
            available_memory_gb = memory_sample[1] if memory_sample is not None else None
            # Suites that passed only on their single retry: recorded, never a silent pass (#2997).
            flaky = list(done.flaky)
            self.record(
                "validated",
                branch=entry["branch"],
                attempt=entry["attempt"],
                outcome="passed" if passed else "failed",
                head=entry["validatedHead"],
                base=entry["base"],
                tree=entry.get("tree"),
                command=list(self.config.validate_command or []),
                minutes=self.minutes(entry.get("startedAt")),
                logPath=entry.get("logPath"),
                **({"peakMemoryGb": peak_memory_gb} if peak_memory_gb is not None else {}),
                **(
                    {"availableMemoryGb": available_memory_gb}
                    if available_memory_gb is not None
                    else {}
                ),
                **({"flaky": flaky} if flaky else {}),
                **(
                    {"testChanges": entry["testChanges"]}
                    if entry.get("testChanges") is not None
                    else {}
                ),
            )
            if flaky:
                self.flaky_event(entry, flaky, entry.get("logPath"))
            if passed:
                entry.pop("run", None)
                entry["state"] = "validated"
                if flaky:
                    entry["flaky"] = flaky
                else:
                    entry.pop("flaky", None)
                if entry.get("slot"):
                    self.release_host_hold(f"slot:{entry['slot']}")
                self.actions.append(f"validated {entry['branch']}")
                if peak_memory_gb is not None and available_memory_gb is not None:
                    self.record_host_measurement(peak_memory_gb, available_memory_gb)
            else:
                verify_run_id = entry.get("verifyRunId")
                tests = list(done.failures) if done.failures is not None else failing_tests(output)
                if isinstance(verify_run_id, str) and tests:
                    with contextlib.suppress(WorldError):
                        self.world.processes.record_verify_failures(
                            self.world.github.repository(),
                            verify_run_id,
                            tests,
                            done.step_failures,
                            self.at,
                        )
                self.eject(entry, "final-failed", output, entry.get("logPath"), done.failures)

    def queue_held(self, prioritized_only: bool = False) -> None:
        """Promote queue-full held branches as room opens; owner holds stay held.

        A branch ``lane-prioritize`` marked goes to the front (``priority_index``), several in
        their held order; ``prioritized_only`` admits only those, as the step does again once
        the front has merged, so such a branch takes the room before a validation starts."""
        room = self.dial("lane.queueMax") - len(self.state["queue"])
        if room <= 0 or not self.state["held"]:
            return
        remaining: list[dict[str, Any]] = []
        front: int | None = None
        for held in self.state["held"]:
            reason = held.get("holdReason")
            movable = reason is None or reason == "queue-full"
            if room > 0 and movable and (held.get("prioritized") or not prioritized_only):
                held.pop("holdReason", None)
                held["state"] = "queued"
                if held.pop("prioritized", None):  # lane-prioritize: next to validate, not last.
                    front = priority_index(self.state["queue"]) if front is None else front
                    self.state["queue"].insert(front, held)
                    front += 1
                else:
                    self.state["queue"].append(held)
                cell = self.cell(held["branch"])
                if cell is not None:
                    cell["state"] = "queued"
                if self.factory.trunk_mode and held.get("change"):
                    self.factory.changes.set_state(str(held["change"]), "queued", at=self.at)
                self.record("queued", branch=held["branch"], attempt=held["attempt"])
                self.actions.append(f"queued {held['branch']}")
                room -= 1
            else:
                remaining.append(held)
        self.state["held"] = remaining

    def start_validations(self) -> None:
        """Give free slots to the branches that need one, in queue order: the queued ones, and the
        validated ones main moved past (``mainMoved``), each requeued only once it has its slot,
        so reruns overlap and no pass is given up to wait for one (lushly-dev/afd#4817).

        A waiting rerun past ``lane.maxBaseReruns`` goes after the queued branches, so reruns no
        check can stand in for never keep a first validation out for ever.
        """
        build = self.lane.get("checkpointBuild")
        needing = self.needing_slots()
        if not needing or (
            build and (not build.get("parallel") or build.get("cleanup") or build.get("copying"))
        ):
            return
        configured = max(1, int(self.dial("lane.slots")))
        active_validating = sum(1 for e in self.state["queue"] if e.get("state") == "validating")
        busy = {
            e.get("slot")
            for e in self.state["queue"]
            if e.get("state") in ("validating", "validated")
        }
        # Sweep all unoccupied configured slots (including retired slots above effective_slots)
        # before reading disk_short so stale CARGO_TARGET_DIR output does not pause the lane.
        sweep_free = [str(n) for n in range(1, configured + 1) if str(n) not in busy]
        self.sweep_builds(sweep_free)
        if active_validating >= configured:
            return
        effective = self.effective_slots()
        allowed = {str(n) for n in range(1, effective + 1)}
        free = [str(n) for n in range(1, effective + 1) if str(n) not in busy]
        for entry in needing:
            if active_validating >= effective:
                return
            reserved = None
            # A rerun goes where its pass ran: the machine there is warm.
            own = entry.get("slot") if entry.get("slot") in allowed else None
            if own is None and not free:
                reserved = self.waiting_slot(entry, allowed, needing)
                if reserved is None:
                    continue
            if not self._can_open_slot(entry, active_validating):
                return
            if build and not lane_checkpoint.admit_branch(self, entry, reserved):
                continue
            # Checked once a slot is to be had, and before a validated branch gives one up.
            if not self.review_verified(entry, self.base_head()):
                if own is not None:
                    free.append(own)
                continue
            slot = (
                own if own is not None else (reserved["slot"] if reserved is not None else free[0])
            )
            acquired = self._acquire_host_hold(slot)
            if not acquired and self.world.validation_lock is not None:
                return
            handed_off = False
            try:
                if build and not lane_checkpoint.admit_branch(self, entry, reserved, release=True):
                    continue
                if reserved is not None:
                    self.release_slot(reserved)
                elif own is None:
                    free.pop(0)
                if entry.get("mainMoved"):
                    self.refresh(entry, str(entry["mainMoved"]), front=False)
                    self.sweep_kept()
                handed_off = True
                started = self.start_validation(entry, slot, lock_acquired=acquired)
            finally:
                if acquired and not handed_off:
                    with contextlib.suppress(WorldError):
                        self.release_host_hold(f"slot:{slot}")
            if not started:
                free.insert(0, slot)  # Ejected before it ran (or lock/host held): keep slot free.
                if self._blocked_on_host_lock is not None or entry.get("machineHoldSince"):
                    return
            else:
                active_validating += 1

    def _acquire_host_hold(self, slot: str) -> bool:
        """Acquire the shared host validation lock for ``slot`` before mutating entry/slot state.
        Returns True when a hold was acquired, False when no lock is configured or blocked."""
        lock = self.world.validation_lock
        if lock is None:
            return False
        blocker = lock.try_acquire(
            f"slot:{slot}", self.world.github.repository(), self.host_lock_pid()
        )
        if blocker is not None:
            self._blocked_on_host_lock = blocker
            self.actions.append(
                f"waiting on host validation lock ({blocker.get('lane')}: "
                f"{blocker.get('repository')})"
            )
            return False
        return True

    def _can_open_slot(self, entry: dict[str, Any], active_validating: int) -> bool:
        """Preflight host disk, memory and shared validation lock before opening a slot."""
        if not self.config.validate_command:
            raise LaneTrouble("The repository adapter names no validate command")
        # A full disk mid-build ejects a good branch (lushly-dev/afd#1565): pause instead.
        try:
            short = disk_short(self.factory, self.state["dials"])
        except Refusal as refusal:
            raise LaneTrouble(f"{refusal.message}. {refusal.suggestion}") from refusal
        if short is not None:
            raise LaneTrouble(
                f"Validating {entry['branch']} waits: {short.message}. {short.suggestion}; "
                "then lane-resume"
            )
        # Do not open an additional concurrent local validation unless host free memory can
        # absorb another slot while staying above host.minFreeGb (lushly-dev/afd#3596);
        # slot 1 still runs so resident cells cannot deadlock the lane.
        if active_validating > 0 and not lane_machine.is_machine_mode(self.config):
            min_free = float(self.dial("host.minFreeGb"))
            slot_need = capacity.estimated_slot_memory_gb(self.state)
            needed_free = min_free + slot_need
            free_mem = self._sample_free_memory()
            if free_mem is not None and free_mem < needed_free:
                self.actions.append(
                    f"waiting for free memory before validating {entry['branch']} "
                    f"({free_mem:g} GB free, need {needed_free:g} GB for another slot "
                    f"above host.minFreeGb {min_free:g})"
                )
                return False
        # Check the shared host validation lock before running review_verified or releasing
        # a kept slot, so waiting on another lane neither re-runs review checks every tick
        # nor evicts a validated branch's slot (lushly-dev/afd#1309).
        lock = self.world.validation_lock
        if lock is not None:
            blocker = lock.check_available(
                self.world.github.repository(), self.host_lock_pid(), register_waiter=True
            )
            if blocker is not None:
                self._blocked_on_host_lock = blocker
                self.actions.append(
                    f"waiting on host validation lock ({blocker.get('lane')}: "
                    f"{blocker.get('repository')})"
                )
                return False
        return True

    def needing_slots(self) -> list[dict[str, Any]]:
        """The entries a validation is to start for, in the order they get slots."""
        queue = self.state["queue"]
        merging = self.in_merge_step()
        found: list[dict[str, Any]] = []
        waiting_intake = waiting_branches(self.state)
        for entry in queue:
            if entry.get("state") == "queued":
                if entry.get("branch") not in waiting_intake:
                    found.append(entry)
                continue
            if entry.get("state") != "validated" or not entry.get("mainMoved"):
                continue
            if merging is not None:
                base_now = str(
                    self._base or merging.get("base") or entry.get("baseSeen") or entry["base"]
                )
                if self.would_wait_for_merge(entry, merging, entry["base"], base_now):
                    continue
            found.append(entry)
        # Keep the front-most non-merging entry (after any merging PR at queue[0]) exempt from
        # demotion: limiting the exemption to queue[0] starves it on a 1-slot lane whenever
        # queued work merges past it and occupies queue[0] on the same step the slot frees.
        waiting = queue[open_index(queue) :]
        first = waiting[0] if waiting else None
        return sorted(
            found,
            key=lambda e: bool(e.get("mainMoved")) and e is not first and self.reruns_spent(e),
        )

    def waiting_slot(
        self,
        entry: dict[str, Any],
        allowed: set[str],
        needing: list[dict[str, Any]],
    ) -> dict[str, Any] | None:
        """The validated entry that gives its slot to ``entry`` (keeping its pass): the last one
        behind it in the queue, else the last one ahead of it that cannot run ahead of ``entry``
        (a ``mainMoved`` entry demoted after ``entry`` past ``lane.maxBaseReruns``, or one held
        back by ``would_strand``)."""
        queue: list[dict[str, Any]] = self.state["queue"]
        at = queue.index(entry)
        behind: dict[str, Any] | None = next(
            (
                e
                for e in reversed(queue[at + 1 :])
                if e.get("state") == "validated" and e.get("slot") in allowed
            ),
            None,
        )
        if behind is not None:
            return behind
        after = {id(item) for item in needing[needing.index(entry) + 1 :]}
        ahead: dict[str, Any] | None = next(
            (
                e
                for e in reversed(queue[:at])
                if e.get("state") == "validated"
                and e.get("slot") in allowed
                and (id(e) in after or self.would_strand(e))
            ),
            None,
        )
        return ahead

    def release_slot(self, entry: dict[str, Any]) -> None:
        """Give a validated entry's slot to the front of the queue, keeping its validation
        (lushly-dev/afd#1452).

        Its checkout moves aside to the lane checkout ``kept-<branch>-<hash>`` with the git
        directory that holds the validation's record, so the validated head is still pushed from
        where it passed; the entry keeps state ``validated`` and its base, and the base checks at
        the front decide whether it runs again. When the checkout cannot move, the validation is
        given up as before (``rerun``, ``slot-needed``).
        """
        slot, branch = entry["slot"], entry["branch"]
        try:
            self.clean_slot_paths(slot)
        except WorldError as exc:
            self.actions.append(f"slot {slot} cleanup deferred before parking: {exc}")
        self._cleaned_slots.discard(slot)
        # A short hash of the branch keeps a/b and a-b apart.
        digest = hashlib.sha256(branch.encode("utf-8")).hexdigest()[:8]
        name = f"kept-{re.sub(r'[^A-Za-z0-9._-]+', '-', branch).strip('-')}-{digest}"
        try:
            path = self.world.git.park_slot(slot, name)
        except WorldError as exc:
            self.requeue(entry, "slot-needed", front=False, detail=f"its checkout stayed: {exc}")
            return
        entry.pop("slot")
        entry["path"] = path
        lane_machine.destroy_machine(self.world, entry, reason="slot-released", force=True)
        kept = self.lane.setdefault("keptCheckouts", [])
        if path not in kept:
            kept.append(path)
        self.record("slot-released", branch=branch, attempt=entry["attempt"], slot=slot, path=path)
        self.actions.append(f"released slot {slot} from {branch}; its validation is kept")

    def sweep_kept(self) -> None:
        """Remove the kept checkouts no validated entry still needs (pushed, merged, ejected,
        dropped or validated again); one that cannot be removed is tried again next step."""
        kept = self.lane.get("keptCheckouts")
        if not kept:
            return
        needed = {
            entry.get("path") for entry in self.state["queue"] if entry.get("state") == "validated"
        }
        for path in list(kept):
            if path in needed:
                continue
            try:
                self.world.git.remove_checkout(path)
            except WorldError as exc:
                self.actions.append(f"kept checkout {path} not removed yet: {exc}")
                continue
            kept.remove(path)

    def start_validation(
        self, entry: dict[str, Any], slot: str, *, lock_acquired: bool = False
    ) -> bool:
        """Start validating ``entry`` in ``slot``; False when ejected or blocked on host lock."""
        base, branch = self.base_head(), entry["branch"]
        log = log_path(branch, entry["attempt"])
        lock = self.world.validation_lock
        hold_id = f"slot:{slot}"
        acquired = lock_acquired
        if not acquired and lock is not None:
            if not self._acquire_host_hold(slot):
                return False
            acquired = True
        started = False
        try:
            try:
                path = self.world.git.prepare_slot(slot, branch, entry["head"])
            except WorldError as exc:
                if BAD_REVISION.search(str(exc)):
                    self.eject(
                        entry, "entry-invalid", f"{entry['head']} cannot be checked out: {exc}"
                    )
                    return False
                raise LaneTrouble(f"Preparing slot {slot} for {branch} failed: {exc}") from exc
            # Read at the queued head itself, before main is merged in, and held at once: an
            # ejection on the way (a conflict, a refused fold) must not carry the edits past it.
            repair = self.repair_gate_edits(entry, path, base)
            if repair and self.hold_for_gate_change(entry, [], None, repair):
                return False
            try:
                merged = self.world.git.merge_main(path, base, keep_open=self.regenerable)
            except WorldError as exc:
                raise LaneTrouble(f"Merging {base} into {branch} did not happen: {exc}") from exc
            regenerated: list[str] = []
            regenerated_paths: list[str] = []
            if merged.open:
                regenerated_paths = list(merged.conflicts)
                outcome = self.regenerate(entry, path, base, merged.conflicts)
                if outcome is None:
                    return False
                merged, regenerated = outcome
            if not merged.clean:
                self.eject(
                    entry, "conflict", f"Conflicts with {base}: {', '.join(merged.conflicts)}"
                )
                return False
            if regenerated:
                self.record(
                    "provenance-rerecorded",
                    branch=branch,
                    attempt=entry["attempt"],
                    base=base,
                    names=regenerated,
                    paths=regenerated_paths,
                )
            # One commit of its own on the base, with the merged tree: what is validated, pushed
            # and merged (lushly-dev/afd#1809).
            try:
                folded = self.world.git.fold(path, base, threads(self.cell(branch)))
            except WorldError as exc:
                raise LaneTrouble(
                    f"Folding {branch} into one commit on {base} failed: {exc}"
                ) from exc
            if folded.refused:
                self.eject(entry, "entry-invalid", folded.refused)
                return False
            # What the branch changes against the base, read while the slot holds it,
            # before start_job so nothing can raise between process spawn and entry.update.
            changed = self.world.git.changed_files(path, base)
            report = self.read_test_changes(entry, path, base, folded.head)
            cell = self.cell(branch)
            if report is not None:
                entry["testChanges"] = report
                if cell is not None:
                    cell["testChanges"] = report
            narrowing = change_report.narrowing_decision_reasons(
                changed, lambda rel: self.world.git.read_file(path, rel)
            )
            if self.hold_for_gate_change(entry, changed, report, narrowing=narrowing):
                return False
            tree = self.world.git.tree(path)
            meta: dict[str, Any] = {
                "slot": slot,
                "path": path,
                "base": base,
                "head": folded.head,
                "tree": tree,
                "changed": changed,
                "report": report,
                "regenerated": regenerated,
                "log": log,
            }
            if lane_machine.is_machine_mode(self.config):
                started = self._start_machine_validation(entry, meta)
                return started
            started = self._start_slot_validation(entry, meta, acquired=acquired)
            return started
        finally:
            if acquired and not started and lock is not None:
                with contextlib.suppress(WorldError):
                    self.release_host_hold(hold_id)

    def _start_slot_validation(
        self, entry: dict[str, Any], meta: dict[str, Any], *, acquired: bool
    ) -> bool:
        """Start validation in a local slot process for ``entry``."""
        slot, path, base = meta["slot"], meta["path"], meta["base"]
        head, tree, changed = meta["head"], meta["tree"], meta["changed"]
        report, regenerated, log = meta["report"], meta["regenerated"], meta["log"]
        branch = entry["branch"]
        verify_run_id = str(uuid.uuid4())
        steps = self.validation_steps(
            entry, path, base, slot, extra_env={RUN_ID_ENV: verify_run_id}
        )
        if steps is None:
            return False
        tracking = self._begin_memory_tracking(entry)
        handle = self.world.processes.start_job(
            steps, cwd=path, log=self.absolute(log), label="validate"
        )
        entry.update(
            state="validating",
            slot=slot,
            path=path,
            base=base,
            validatedHead=head,
            tree=tree,
            changed=changed,
            startedAt=self.at,
            run=handle,
            verifyRunId=verify_run_id,
            logPath=log,
            **tracking,
            **({"testChanges": report} if report is not None else {}),
        )
        lock = self.world.validation_lock
        if acquired and lock is not None:
            job_pid, job_started = parse_job_handle(handle)
            lock.set_job(
                f"slot:{slot}",
                self.world.github.repository(),
                self.host_lock_pid(),
                job_pid,
                job_started,
            )
        self.record(
            "validation-started",
            branch=branch,
            attempt=entry["attempt"],
            head=head,
            base=base,
            slot=slot,
            **({"regenerated": regenerated} if regenerated else {}),
        )
        if regenerated:
            self.actions.append(f"regenerated {', '.join(regenerated)} for {branch}")
        self.actions.append(f"validating {branch} in slot {slot}")
        return True

    def _start_machine_validation(self, entry: dict[str, Any], meta: dict[str, Any]) -> bool:
        """Start validation in a Loam OS machine for ``entry``."""
        slot, path, base = meta["slot"], meta["path"], meta["base"]
        head, tree, changed = meta["head"], meta["tree"], meta["changed"]
        report, regenerated, log = meta["report"], meta["regenerated"], meta["log"]
        branch = entry["branch"]
        if not lane_machine.check_branch_toolchains(self, entry, path, changed):
            return False
        raw_steps: list[dict[str, Any]] = []
        if self.config.install:
            raw_steps.append(
                {
                    "label": "install",
                    "args": list(self.config.install),
                    "timeout": loam_os.DEFAULT_STEP_TIMEOUTS["install"],
                }
            )
        carry = self.carry(entry, head)
        args = carry["args"] if carry else list(self.config.validate_command or [])
        validate_step: dict[str, Any] = {"label": "validate", "args": args}
        if carry and carry.get("env"):
            validate_step["env"] = carry["env"]
        raw_steps.append(validate_step)
        machine_id = lane_machine.ensure_machine(
            self,
            entry,
            branch=branch,
            newly_seated=not bool(entry.get("machineId")),
            run_seconds=lane_machine.run_seconds(raw_steps, self.config),
        )
        if machine_id is None:
            return False
        run_id = lane_machine.start_run(
            self,
            entry,
            machine_id=machine_id,
            branch=branch,
            head=head,
            base=base,
            steps=raw_steps,
            include_verify_record=True,
        )
        if run_id is None:
            return False
        tracking = self._begin_memory_tracking(entry)
        entry.update(
            state="validating",
            slot=slot,
            path=path,
            base=base,
            validatedHead=head,
            tree=tree,
            changed=changed,
            startedAt=self.at,
            run=f"loam-os:{run_id}",
            machineId=machine_id,
            machineRun=run_id,
            logPath=log,
            **tracking,
            **({"testChanges": report} if report is not None else {}),
            **({"carryFrom": carry["head"], "carryRun": carry["run"]} if carry else {}),
        )
        self.record(
            "validation-started",
            branch=branch,
            attempt=entry["attempt"],
            head=head,
            base=base,
            slot=slot,
            machineId=machine_id,
            machineRun=run_id,
            **({"regenerated": regenerated} if regenerated else {}),
            **({"carryFrom": carry["head"], "moved": carry["moved"]} if carry else {}),
        )
        if regenerated:
            self.actions.append(f"regenerated {', '.join(regenerated)} for {branch}")
        self.actions.append(
            f"validating {branch} in slot {slot} (machine {machine_id}, run {run_id})"
        )
        return True

    def validation_steps(
        self,
        entry: dict[str, Any],
        path: str,
        base: str,
        slot: str,
        *,
        extra_env: dict[str, str] | None = None,
    ) -> list[dict[str, Any]] | None:
        """The validation job's steps, on the Node the merged slot's ``.nvmrc`` names. That Node
        missing ejects the branch as ``node-missing`` when the branch changed ``.nvmrc``; when
        the ``.nvmrc`` is the base's own, no branch is to blame, and the lane pauses
        (lushly-dev/afd#1352). A branch that deletes ``.nvmrc`` is ejected the same way, never
        validated on the host's default Node, and so is one that leaves it blank
        (lushly-dev/afd#1505). None when the branch was
        ejected."""
        try:
            steps = self.job_steps(
                "validate",
                self.config.validate_command or [],
                path,
                slot,
                entry["branch"],
                extra_env=extra_env,
            )
        except NodeUnavailable as unavailable:
            if ".nvmrc" not in self.world.git.changed_files(path, base):
                raise
            self.eject(entry, "node-missing", unavailable.for_branch())
            return None
        kept = self.world.git.read_file(path, ".nvmrc")
        if not (kept or "").strip() and ".nvmrc" in self.world.git.changed_files(path, base):
            self.eject(entry, "node-missing", NVMRC_DELETED if kept is None else NVMRC_BLANK)
            return None
        return steps

    def regenerable(self, conflicts: tuple[str, ...]) -> bool:
        """Whether every conflicting path is a file the adapter's ``regenerate`` writes."""
        specs = self.config.regenerate
        return bool(specs) and all(any(matches(c, s.paths) for s in specs) for c in conflicts)

    def regenerate(
        self, entry: dict[str, Any], path: str, base: str, conflicts: tuple[str, ...]
    ) -> tuple[MergeOutcome, list[str]] | None:
        """Write the conflicting generated files again and commit the merge (lushly-dev/afd#1410).

        Each ``regenerate`` entry whose paths conflict runs in the slot while the merge is open;
        it writes and stages its files. One that refuses (a real conflict in what it merges)
        ejects as ``conflict``, as before; one that cannot run is the lane's trouble. The merge is
        committed only when nothing is left unmerged. None when the branch was ejected.
        """
        names: list[str] = []
        node: list[str] | None = None
        for spec in self.config.regenerate:
            if not any(matches(conflict, spec.paths) for conflict in conflicts):
                continue
            if node is None:
                # The base's pinned Node, from its clean review slot: never the lane's own PATH
                # (lushly-dev/afd#4009), and never the merge slot's .nvmrc, which is the
                # branch's own until validation has judged it (lushly-dev/afd#1352).
                try:
                    review = self.world.git.prepare_slot(REVIEW_SLOT, "", base)
                    node = self.base_node_path(review, f"regenerating files for {entry['branch']}")
                except (WorldError, LaneTrouble) as exc:
                    self.world.git.abort_merge(path)
                    if isinstance(exc, LaneTrouble):
                        raise
                    raise LaneTrouble(
                        f"Preparing the review slot at {base} to regenerate files failed: {exc}"
                    ) from exc
            try:
                done = self.world.processes.run(
                    spec.run,
                    cwd=path,
                    timeout=REGENERATE_TIMEOUT,
                    label=f"regenerate:{spec.name}",
                    path=node,
                )
            except WorldError as exc:
                self.world.git.abort_merge(path)
                raise LaneTrouble(
                    f"Regenerating {spec.name} for {entry['branch']} could not run: {exc}"
                ) from exc
            if done.returncode != 0:
                self.world.git.abort_merge(path)
                why = (first_lines(done.stderr + "\n" + done.stdout) or ["no output"])[0]
                self.eject(
                    entry,
                    "conflict",
                    f"Conflicts with {base}: {', '.join(conflicts)}; {spec.name} could not "
                    f"merge them: {why}",
                )
                return None
            names.append(spec.name)
        try:
            return self.world.git.finish_merge(path), names
        except WorldError as exc:
            self.world.git.abort_merge(path)
            raise LaneTrouble(f"Committing the merge for {entry['branch']} failed: {exc}") from exc

    def read_test_changes(
        self, entry: dict[str, Any], path: str, base: str, head: str
    ) -> dict[str, Any] | None:
        """Run the adapter's ``test_changes`` command from the base's clean ``review`` slot.

        Running both the script and its commit-to-commit git reads from ``checkout`` (the clean
        ``review`` slot at ``base``, never the candidate checkout ``path``) guarantees a branch
        cannot silence findings via a tampered script or working-tree ``.gitattributes`` (same
        trust boundary as ``review_verified``). Missing ``{base}``/``{head}`` placeholders or
        any command failure is the lane's trouble rather than a clean report.
        """
        command = self.config.test_changes
        if not command:
            return None
        missing = [
            token for token in ("{base}", "{head}") if not any(token in part for part in command)
        ]
        if missing:
            raise LaneTrouble(
                f"The repository adapter's test_changes must name {', '.join(missing)}, so the "
                "lane compares the requested base and head commits"
            )
        try:
            checkout = self.world.git.prepare_slot(REVIEW_SLOT, "", base)
        except WorldError as exc:
            raise LaneTrouble(
                f"Preparing the review slot at {base} for test changes failed: {exc}"
            ) from exc
        node = self.base_node_path(checkout, f"reading test changes for {entry['branch']}")
        try:
            return change_report.run_report(
                self.factory, cwd=checkout, worktree=checkout, base=base, head=head, path=node
            )
        except WorldError as exc:
            raise LaneTrouble(f"Reading test changes for {entry['branch']} failed: {exc}") from exc

    def repair_gate_edits(self, entry: dict[str, Any], path: str, base: str) -> list[str]:
        """What a repair's queued head newly edits in ``gate_paths``, as reasons to hold it.

        ``lane-enqueue`` refused these already, but it ran the cell's own copy of that check
        and of ``gate_paths``, which the branch can change. This one binds: the lane's code and
        config, the lane's fetch of the base, and the slot checked out at the queued head. Empty
        for a branch never ejected for a failing check, or whose queued head ``gate-allow``
        covers. Edits that cannot be read are a reason too, so the repair waits for a person
        rather than passing unread."""
        branch = entry["branch"]
        repair = queue.repair_since(
            self.factory, branch, self.cell(branch), self.state, entry.get("head", "")
        )
        if repair is None:
            return []
        cause, since = repair
        try:
            edits = self.world.git.repair_edits(
                path, base, since, lambda name: matches(name, self.config.gate_paths)
            )
        except WorldError as exc:
            return [f"its repair after {cause} has gate edits the lane could not read: {exc}"]
        return [f"its repair after {cause} edits gate path {name}" for name in sorted(edits)]

    def hold_for_gate_change(
        self,
        entry: dict[str, Any],
        changed: list[str],
        report: dict[str, Any] | None,
        repair: list[str] | None = None,
        narrowing: list[str] | None = None,
    ) -> bool:
        """Authoritative "never improves by checking less" hold for ``area:factory``, for any
        repair whose gate edits ``repair_gate_edits`` found, and for any branch adding a narrowing
        gate decision entry (``trigger-narrowed``, ``moved-to-daily``, ``retired``).

        Even if a branch slipped past ``lane-enqueue``'s advisory check (e.g. by altering its
        own copy of ``report-test-changes.mjs`` or ``.gitattributes``), the lane holds it here
        before validation and persists the authoritative report on a ``held`` attempt record.
        """
        changed_gate = [path for path in changed if matches(path, self.config.gate_paths)]
        reasons = list(repair or [])
        reasons.extend(narrowing or [])
        checks_less = change_report.check_less_reasons(report, gate_paths=changed_gate)
        if not reasons and not checks_less:
            return False
        branch = entry["branch"]
        cell = self.cell(branch)
        if change_report.is_gate_change_approved(cell, entry.get("head", "")):
            return False
        if checks_less and self.changes_the_factory(entry, cell):
            for reason in checks_less:
                if reason not in reasons:
                    reasons.append(reason)
        if not reasons:
            return False
        lane_machine.destroy_machine(self.world, entry, reason="gate-change-held", force=True)
        self.state["queue"].remove(entry)
        for key in VALIDATION_FIELDS:
            entry.pop(key, None)
        if report is not None:
            entry["testChanges"] = report
        detail, lines = change_report.summarize_hold(reasons)
        entry.update(
            state="held",
            holdReason=change_report.GATE_CHANGE_HOLD,
            holdReasons=lines,
            holdDetail=detail,
        )
        self.state["held"].append(entry)
        if cell is not None:
            cell["state"] = "held"
        self.record(
            "held",
            branch=branch,
            attempt=entry["attempt"],
            holdReason=change_report.GATE_CHANGE_HOLD,
            detail=detail,
            **({"testChanges": report} if report is not None else {}),
        )
        for event in self.state["events"]:
            if (
                is_open(event)
                and event.get("type") == "gate-change-held"
                and event.get("branch") == branch
            ):
                event["open"] = False
                event["resolution"] = {"by": "lane", "at": self.at}
        self.event(
            "gate-change-held",
            branch=branch,
            reason=change_report.GATE_CHANGE_HOLD,
            detail=detail,
            lines=lines,
            needsOwner=change_report.GATE_CHANGE_HOLD,
        )
        self.actions.append(f"held {branch} ({change_report.GATE_CHANGE_HOLD})")
        return True

    def changes_the_factory(self, entry: dict[str, Any], cell: dict[str, Any] | None) -> bool:
        """Whether the branch is an improvement cell or one of its issues is ``area:factory``."""
        if (cell or {}).get("improvement"):
            return True
        try:
            issues = [self.world.github.get_issue(number) for number in entry.get("issues", [])]
        except WorldError as exc:
            raise LaneTrouble(
                f"Reading issues for {entry['branch']} gate-change check failed: {exc}"
            ) from exc
        return change_report.is_factory_branch(issues, cell)

    def _gateway_review_verified(self, entry: dict[str, Any]) -> bool:
        """``review_verified`` from the factory gateway's record of the queued head (G2).

        The record is kept by the gateway, not in the branch or its worktree, so no copy of a
        verifier the branch could change takes part, and a hand-off needs nothing carried. No
        passing record ejects; a gateway that cannot answer is the lane's trouble, so an outage
        pauses the lane rather than ejecting every branch."""
        head = entry["head"]
        try:
            record = self.world.github.review_get(head)
        except WorldError as exc:
            raise LaneTrouble(
                f"Reading the review of {entry['branch']} from the factory gateway failed: {exc}"
            ) from exc
        why = queue.gateway_review_refusal(record, head)
        if why is None and self.config.review_writer == "bound":
            why = queue.review_writer_refusal(record, entry)
        if why is not None:
            self.eject(entry, "review-unverified", why)
            return False
        return True

    def review_verified(self, entry: dict[str, Any], base: str) -> bool:
        """Whether the base's review verifier accepts the cell's review of the queued head.

        ``lane-enqueue`` ran the cell's own copy of the verifier, which the branch can change;
        this check binds (lushly-dev/afd#1308). It runs the lane's ``review_evidence`` in the
        ``review`` slot, a clean checkout of ``base``, so the verifier is the copy the merge
        lands on, and ``{worktree}`` names the cell's worktree, where its record is kept. A
        refusal (exit ``REVIEW_REFUSED``), or a worktree that is gone, ejects; any other failure
        of the verifier (it cannot start, times out, crashes or is called wrongly) is the lane's
        trouble, so a verifier broken on the base pauses the lane rather than ejecting every
        branch.
        """
        if self.config.review_source == "gateway":
            return self._gateway_review_verified(entry)
        command = self.config.review_evidence
        if not command or not any("{worktree}" in part for part in command):
            raise LaneTrouble(
                "The repository adapter's review_evidence must name {worktree}, so the lane can "
                "check each cell's review with the base's verifier"
            )
        cell = self.cell(entry["branch"]) or {}
        worktree: str
        if entry.get("handoff"):
            review_record = entry.get("reviewRecord")
            if not review_record:
                detail = (
                    "Lane host recovered without the hand-off's review record; re-run "
                    "lane-handoff from the originating machine"
                    if entry.get("recovered")
                    else "No review record came with the hand-off"
                )
                self.eject(entry, "review-unverified", detail)
                return False
            try:
                worktree = self.world.git.prepare_slot(
                    "handoff-review", entry["branch"], entry["head"]
                )
                self.world.git.write_git_file(worktree, handoff.REVIEW_RECORD_FILE, review_record)
            except WorldError as exc:
                if BAD_REVISION.search(str(exc)):
                    self.eject(
                        entry, "review-unverified", f"Preparing hand-off review failed: {exc}"
                    )
                    return False
                raise LaneTrouble(
                    f"Preparing hand-off review for {entry['branch']} failed: {exc}"
                ) from exc
        else:
            raw_worktree = cell.get("worktree")
            if not isinstance(raw_worktree, str) or not raw_worktree:
                self.eject(entry, "review-unverified", "No worktree is recorded for its cell")
                return False
            worktree = raw_worktree
            try:
                self.world.git.head(worktree)
            except WorldError as exc:
                self.eject(entry, "review-unverified", f"Its worktree {worktree} is gone: {exc}")
                return False
        try:
            checkout = self.world.git.prepare_slot(REVIEW_SLOT, "", base)
        except WorldError as exc:
            raise LaneTrouble(f"Preparing the review slot at {base} failed: {exc}") from exc
        argv = [
            part.replace("{head}", entry["head"]).replace("{worktree}", worktree)
            for part in command
        ]
        path = self.base_node_path(checkout, f"checking the review of {entry['branch']}")
        try:
            done = self.world.processes.run(
                argv, cwd=checkout, timeout=REVIEW_TIMEOUT, label="review-evidence", path=path
            )
        except WorldError as exc:
            raise LaneTrouble(f"Checking the review of {entry['branch']} failed: {exc}") from exc
        output = done.stderr + "\n" + done.stdout
        if done.returncode == REVIEW_REFUSED:
            self.eject(entry, "review-unverified", output)
            return False
        if done.returncode != 0:
            raise LaneTrouble(
                f"The review verifier failed for {entry['branch']} (exit {done.returncode}): "
                f"{(first_lines(output) or ['no output'])[0]}"
            )
        return True


def _plan_capacity_edge(
    factory: Factory, state: dict[str, Any]
) -> tuple[bool, Plan | None, float] | None:
    """Return ``(want_arm, chosen_plan, ceiling)`` when local admission gates and plan readings
    indicate a potential plan-capacity transition edge, or ``None`` otherwise."""
    lane = state["lane"]
    if lane.get("paused") or lane.get("draining") or lane.get("stopRequested") or state.get("held"):
        return None
    overrides = state["dials"]
    if len(holding_seats(state)) >= dials.value(overrides, "cells.max"):
        return None
    try:
        plans = read_plans(factory)
    except (Refusal, WorldError):
        return None  # Unknown plan reading: cannot arm, clear or trigger.
    allowed = cell_plans(plans, overrides)
    if not allowed:
        return None  # Provider restrictions leave no allowed plan.
    ceiling = float(dials.value(overrides, "plans.ceiling"))
    choice = choose_plan(allowed, ceiling, factory.world.clock.now())
    if choice.plan is None and any(plan.stale is not None for plan in allowed):
        return None  # Stale or partly-stale allowed plan reading cannot confirm a ceiling block.
    tracker = lane.get("planCapacity")
    blocked = isinstance(tracker, dict) and tracker.get("blocked") is True
    if choice.plan is not None and not blocked:
        return None  # First healthy sample (or already disarmed): stay silent.
    if choice.plan is None and blocked:
        return None  # Already armed on this plan-ceiling episode.
    try:
        free_mem = float(factory.world.machine.free_memory_gb())
    except (Refusal, WorldError, OSError, ValueError, KeyError, IndexError):
        return None  # Unknown memory reading: cannot arm, clear or trigger.
    if free_mem < dials.value(overrides, "host.minFreeGb"):
        return None
    try:
        if disk_short(factory, overrides) is not None:
            return None
    except (Refusal, WorldError, OSError):
        return None
    return (choice.plan is None, choice.plan, ceiling)


def check_plan_capacity(factory: Factory) -> list[str]:
    """Track a confirmed plan-ceiling block and emit one ``plan-capacity-restored`` event on the
    first subsequent fresh, eligible reading below ``plans.ceiling`` (lushly-dev/afd#5010).

    Reads the GitHub backlog outside ``state.lock`` and throttles non-transitioning probes so an
    idle ceiling-blocked lane with an empty or failing backlog does not poll GitHub every 5 s or
    hold the state lock across network calls. Transition state and event persist atomically.
    """
    edge = _plan_capacity_edge(factory, factory.store.read())
    if edge is None:
        return []
    want_arm, _, _ = edge
    now = factory.world.clock.now()
    cooldown_key = (str(factory.store.state_path), want_arm)
    last_checked = _BACKLOG_CHECK_AT.get(cooldown_key)
    if (
        last_checked is not None
        and 0 <= (now - last_checked).total_seconds() < PLAN_CAPACITY_BACKLOG_INTERVAL_SECONDS
    ):
        return []
    try:
        backlog = read_backlog(factory)
    except (Refusal, WorldError):
        _BACKLOG_CHECK_AT[cooldown_key] = now
        return []  # Unknown backlog reading: cannot arm, clear or trigger.
    if not dispatchable(backlog):
        _BACKLOG_CHECK_AT[cooldown_key] = now
        return []
    try:
        with factory.store.update("plan capacity") as state:
            confirmed = _plan_capacity_edge(factory, state)
            if confirmed is None or confirmed[0] != want_arm:
                return []
            _, chosen, ceiling = confirmed
            _BACKLOG_CHECK_AT.pop(cooldown_key, None)
            _BACKLOG_CHECK_AT.pop((str(factory.store.state_path), not want_arm), None)
            at = format_time(factory.world.clock.now())
            if want_arm:
                state["lane"]["planCapacity"] = {"blocked": True, "at": at}
                return []
            assert chosen is not None
            state["lane"]["planCapacity"] = {"blocked": False, "at": at}
            if has_undelivered_eligibility_event(state):
                return []
            emit(
                state,
                at,
                "plan-capacity-restored",
                reason="plan-below-ceiling",
                detail=(
                    f"Plan capacity returned: {chosen.id} is at "
                    f"{chosen.used:g}% (ceiling {ceiling:g}%)"
                ),
            )
            return ["event plan-capacity-restored"]
    except StateLocked:
        return []


def step(factory: Factory, *, poll_inbox: bool = True) -> list[str]:
    """One step of the loop; what it did."""
    with factory.store.update("lane step") as state:
        runner = Step(factory, state, poll_inbox=poll_inbox)
        if reconcile(runner) is not None:
            return runner.actions
        actions = runner.run()
        failed = runner.failed
        acks = list(runner._pending_gateway_acks)
    for consumer, kinds, ids in acks:
        reader = getattr(factory.world.github, "gateway_events", None)
        if callable(reader):
            with contextlib.suppress(WorldError):
                reader(consumer, kinds, timeout_ms=0, peek=True, ack_ids=ids)
    if not failed:
        actions.extend(check_plan_capacity(factory))
    return actions
