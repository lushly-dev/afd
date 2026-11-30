"""Measuring the lane host's capacity (lushly-dev/afd#3498).

Until a host has been measured, its ``suggestedSlots`` is 1; ``dial-set lane.slots`` refuses
more (``status.slots_ceiling``). While exactly one validation runs here (no other validation and
no coverage run: the host validation lock keeps other lanes off), each lane step samples the
host: memory in use above the baseline read when the validation started, and CPU busy in cores'
worth (``Machine.cpu_busy_cores``). A validation that another overlapped (marked as soon as the
other starts, and at every sample) is not counted, nor one that failed, finished before a
sample or had a sample fail, since a missed sample may have been its peak.

Each counted validation's peaks go on its ``validated`` record and into the lane's
``hostMeasurements`` (the last ``MEASUREMENTS_KEPT``). From the ``MEASURED_AFTER``-th on, the
lane publishes this machine's host record with ``measured: true``, the largest peaks it kept and
``suggested_slots`` of them. ``lane-host-probe`` carries them over.

Measuring is advisory: a reading that fails is kept in ``hostMeasureError`` until a reading
works, a publish that fails in ``hostPublishError`` until a publish works, and neither fails
the step. A publish that fails keeps the
measurements, and the next counted validation publishes again. The state changes only when a
peak rises or a measurement starts, is spoiled or ends, so a steady validation writes no state
line per step. A Windows machine's first CPU reading
spans ``CPU_FIRST_WINDOW`` seconds of its own, the one wait a step makes for it.
"""

from __future__ import annotations

import dataclasses
import math
from typing import Any

from botcore_factory.lane_base import StepBase
from botcore_factory.world import HostRecord

#: Measured validations before a host's record says ``measured: true``.
MEASURED_AFTER = 3
#: Measured validations the lane keeps; the record uses the largest peaks among them.
MEASUREMENTS_KEPT = 5
#: Share of the host's memory the slots may take together.
MEMORY_HEADROOM = 0.8
#: The most slots a measurement suggests, however large the host.
MAX_SUGGESTED_SLOTS = 4
PUBLISHING = "publishing the host record"
#: Where the lane keeps the latest failed reading and failed publish, apart, so a good reading
#: never hides a publish that has not worked yet.
READING_ERROR, PUBLISH_ERROR = "hostMeasureError", "hostPublishError"


def spoil_measurements(state: dict[str, Any]) -> None:
    """Something else starts beside the validations under measurement: none of them counts."""
    for entry in state["queue"]:
        if entry.get("state") == "validating" and "measure" in entry:
            entry["measure"]["overlapped"] = True


def suggested_slots(
    memory_gb: float, cores: int, peak_memory_gb: float, peak_cpu_cores: float
) -> int:
    """``max(1, min(floor(0.8 * memoryGb / peakMemoryGb), floor(cores / peakCpuCores), 4))``;
    a peak of nothing does not limit."""
    by_memory = (
        math.floor(MEMORY_HEADROOM * memory_gb / peak_memory_gb)
        if peak_memory_gb > 0
        else MAX_SUGGESTED_SLOTS
    )
    by_cpu = math.floor(cores / peak_cpu_cores) if peak_cpu_cores > 0 else MAX_SUGGESTED_SLOTS
    return max(1, min(by_memory, by_cpu, MAX_SUGGESTED_SLOTS))


class Measuring(StepBase):
    def _in_use_gb(self) -> float:
        machine = self.world.machine
        return machine.memory_gb() - machine.free_memory_gb()

    def _note(self, what: str, exc: Exception, key: str = READING_ERROR) -> None:
        self._failed(key, f"{what} failed: {type(exc).__name__}: {exc}")

    def _failed(self, key: str, error: str) -> None:
        """Keep the latest failure under ``key`` (lane-status shows it), written only when it
        changes, so a reading that fails every step does not spam state.log."""
        if (self.lane.get(key) or {}).get("error") != error:
            self.lane[key] = {"at": self.at, "error": error}

    def _cleared(self, key: str = READING_ERROR) -> None:
        """A reading (or a publish, for ``PUBLISH_ERROR``) worked: its earlier failure is over.
        Popped only when present, so nothing ticks."""
        self.lane.pop(key, None)

    def _running(self) -> list[dict[str, Any]]:
        return [e for e in self.state["queue"] if e.get("state") == "validating"]

    def measure_baseline(self) -> float | None:
        """Memory in use before a validation starts, when nothing else runs; None otherwise."""
        if self._running() or self.lane.get("coverage"):
            spoil_measurements(self.state)
            return None
        try:
            baseline = self._in_use_gb()
            # Starts a Windows machine's CPU window here, so the first sample spans the
            # validation only.
            self.world.machine.cpu_busy_cores()
        except Exception as exc:  # Advisory: a reading never fails the lane step.
            self._note("a baseline reading", exc)
            return None
        self._cleared()
        return baseline

    def start_measuring(self, entry: dict[str, Any], baseline: float | None) -> None:
        if baseline is not None:
            entry["measure"] = {
                "baselineGb": round(baseline, 2),
                "peakMemoryGb": 0.0,
                "peakCpuCores": 0.0,
                "sampled": False,
            }

    def sample_host(self) -> None:
        """Sample the host for the one validation that runs; any overlap spoils every
        measurement under way. Runs before the step polls validations."""
        running = [e for e in self._running() if "measure" in e]
        if not running:
            return
        if len(self._running()) > 1 or self.lane.get("coverage"):
            for entry in running:
                entry["measure"]["overlapped"] = True
            return
        [entry] = running
        measure = entry["measure"]
        if measure.get("overlapped") or measure.get("failed"):
            return
        try:
            above = self._in_use_gb() - measure["baselineGb"]
            cpu = self.world.machine.cpu_busy_cores()
        except Exception as exc:  # Advisory: a reading never fails the lane step.
            self._note("a sample", exc)
            measure["failed"] = True  # A missed sample may have been the peak.
            return
        self._cleared()
        # Assigned only when they change: a steady validation leaves the state as it was.
        updates = {
            "peakMemoryGb": round(max(measure["peakMemoryGb"], above, 0.0), 2),
            "peakCpuCores": round(max(measure["peakCpuCores"], cpu), 2),
            "sampled": True,
        }
        for key, value in updates.items():
            if measure[key] != value:
                measure[key] = value

    def finish_measuring(self, entry: dict[str, Any], passed: bool) -> dict[str, Any]:
        """The peaks to put on a finished validation's record (none when it does not count),
        publishing the host record once enough validations were measured."""
        measure = entry.pop("measure", None)
        if (
            not passed
            or not measure
            or measure.get("overlapped")
            or measure.get("failed")
            or not measure.get("sampled")
        ):
            return {}
        peaks = {
            "peakMemoryGb": measure["peakMemoryGb"],
            "peakCpuCores": measure["peakCpuCores"],
        }
        kept = self.lane.setdefault("hostMeasurements", [])
        kept.append(
            {"branch": entry["branch"], "attempt": entry["attempt"], "at": self.at, **peaks}
        )
        del kept[:-MEASUREMENTS_KEPT]
        if len(kept) >= MEASURED_AFTER:
            self._publish_measurement(kept)
        return peaks

    def _publish_measurement(self, kept: list[dict[str, Any]]) -> None:
        machine = self.world.machine
        try:
            names, me = machine.names(), machine.alias()
            mine = sorted(
                (r for r in self.world.git.host_records() if r.id in names),
                key=lambda r: r.id != me,
            )
            if not mine:
                self._failed(
                    PUBLISH_ERROR,
                    f"{PUBLISHING} failed: this machine has none yet (lane-host-probe "
                    "publishes one)",
                )
                return
            record: HostRecord = mine[0]
            cores = record.cores or machine.cores()
            memory_gb = record.memory_gb or machine.memory_gb()
            peak_memory = max(m["peakMemoryGb"] for m in kept)
            peak_cpu = max(m["peakCpuCores"] for m in kept)
            slots = suggested_slots(memory_gb, cores, peak_memory, peak_cpu)
            self.world.git.publish_host_record(
                dataclasses.replace(
                    record,
                    measured=True,
                    suggested_slots=slots,
                    peak_memory_gb=peak_memory,
                    peak_cpu_cores=peak_cpu,
                    measured_at=self.at,
                    measured_validations=len(kept),
                )
            )
        except Exception as exc:  # Advisory: the next measured validation publishes again.
            self._note(PUBLISHING, exc, PUBLISH_ERROR)
            return
        self._cleared(PUBLISH_ERROR)
        self.actions.append(
            f"measured {record.id}: suggestedSlots {slots} (peaks {peak_memory} GB, "
            f"{peak_cpu} cores over {len(kept)} validations)"
        )
