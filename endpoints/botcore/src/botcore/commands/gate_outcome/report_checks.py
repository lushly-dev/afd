"""`gate-outcome-report` by check: each check's runs in each event (including `local`, from
the `runs` source), how they ended, what they cost, the quiet ones marked, and the checks known
that the record has no run of.

A CI check's rows come only from runs whose jobs and steps are in the record (`coverage.
steps_share` says what share that is). A step GitHub marks skipped, or one that never started,
is `not-run`, apart, and is not a run of that check. The commands of a hook group step are
checks of their own and the step is not: a command ends as its step did, except where the
step's summary was read, which says how each command ended and its seconds. A failed group
step whose summary could not be read leaves its commands' ends unknown, and they are counted as
`result_unknown`, never guessed. Local rows (`where: local`) come from the `runs` source's
`verify` lines (`pnpm verify`).
"""

from __future__ import annotations

import difflib
from collections import Counter
from dataclasses import dataclass, field

from botcore.commands.gate_outcome.checks import Known, check_id, housekeeping, label_of, local_id
from botcore.commands.gate_outcome.collect import share
from botcore.commands.gate_outcome.evidence import resolve_verify_step_name
from botcore.commands.gate_outcome.evidence_read import leg_of
from botcore.commands.gate_outcome.record import parse_time

STEP_ENDS = {
    "success": "passed",
    "failure": "failed",
    "timed_out": "failed",
    "cancelled": "cancelled",
    "skipped": "not-run",
    None: "not-run",
}
CHECK_COUNTS = ("passed", "failed", "cancelled", "not-run")
RAN = ("passed", "failed", "cancelled")
AFTER = ("failed", "cancelled", "unknown")
MIN_RATE = 20
RUN_ENDS = {"success": "passed", "failure": "failed", "timed_out": "failed",
            "startup_failure": "failed", "cancelled": "cancelled"}  # fmt: skip


def _file(path: str) -> str:
    return path.rsplit("/", 1)[-1]


@dataclass
class CheckRow:
    check: str
    file: str
    job: str
    step: str
    command: str | None
    where: str
    known: bool
    verdict: bool = False
    counts: Counter = field(default_factory=Counter)
    unknown: int = 0  # a command whose failed group step's summary could not be read
    seconds: float = 0.0
    timed: int = 0  # runs whose seconds are known
    later: Counter = field(default_factory=Counter)
    local: str | dict | None = "absent"

    @property
    def runs(self) -> int:
        return sum(self.counts[end] for end in RAN)

    def to_json(self) -> dict:
        data: dict = {"check": self.check, "workflow": self.file, "job": self.job,
                      "step": self.step}  # fmt: skip
        if self.command is not None:
            data["command"] = self.command
        data["where"] = self.where
        if self.verdict:
            data["verdict"] = True
        data["runs"] = self.runs
        for end in CHECK_COUNTS:
            data[end] = self.counts[end]
        if self.counts["other"]:
            data["other"] = self.counts["other"]
        if self.command is not None or self.unknown:
            data["result_unknown"] = self.unknown
        data["passed_on_later_attempt"] = sum(self.later.values())
        data["passed_after"] = {kind: self.later[kind] for kind in AFTER}
        data["minutes"] = round(self.seconds / 60, 1)
        data["timed"] = self.timed
        data["quiet"] = self.counts["passed"] > 0 and not self.counts["failed"] and not self.unknown
        if self.where != "local" and self.local is not None:
            data["local"] = self.local
        data["known"] = self.known
        over = self.counts["passed"] + self.counts["failed"]
        if over < MIN_RATE:
            data["rates"] = "too-few"
        else:
            data["rates"] = "given"
            data["failed_per_100_completed"] = round(100 * self.counts["failed"] / over, 1)
        return data

    def local_summary(self) -> dict:
        summary: dict = {
            "runs": self.runs,
            "passed": self.counts["passed"],
            "failed": self.counts["failed"],
            "cancelled": self.counts["cancelled"],
            "not-run": self.counts["not-run"],
        }
        if self.command is not None or self.unknown:
            summary["result_unknown"] = self.unknown
        return summary


def observed_jobs(record) -> dict[str, set[str]]:  # noqa: ANN001 - a Record
    """Each workflow file's job names the record has seen, from every shape."""
    seen: dict[str, set[str]] = {}
    for shape in record.shapes.values():
        file = _file(shape["workflow"])
        seen.setdefault(file, set()).update(job for job, _ in shape["jobs"])
    for line in record.folds.values():  # and every job a folded day saw
        jobs = seen.setdefault(_file(line["workflow"]), set())
        if line["kind"] == "folded-check":
            jobs.add(line["job"])
        else:
            jobs.update(line["checks"]["jobs_seen"] + line["checks"]["jobs_skipped"])
    return seen


_LOCAL_COMMAND_END: dict[str, str | None] = {
    "passed": "passed",
    "failed": "failed",
    "not-run": None,
    "unknown": "unknown",
}


def verify_outcomes(
    line: dict, known: Known | None, seen: dict[str, set[str]]
) -> dict[str, tuple[str, float | None, str, str, str, str | None]]:
    """Every check a single local `verify` run planned: id -> (end, seconds, workflow, job,
    step, command)."""
    changed = line["tree_at_end"] is not None and line["tree_at_end"] != line["tree"]
    step_seconds: list[float | None] = line.get("seconds") or []
    planned: dict[str, tuple[list[str | None], list[float], str, str, str, str | None]] = {}
    for index, entry in enumerate(line["steps"]):
        workflow, job, leg, step, name, result, _cwd, commands = entry
        took = step_seconds[index] if index < len(step_seconds) else None
        ran_took = (
            float(took) if took is not None and result in ("passed", "failed", "stopped") else None
        )
        if job is None:
            kept_name = resolve_verify_step_name(workflow, None, name, known)
            ident = local_id(kept_name)
            bucket = planned.setdefault(ident, ([], [], workflow, "local", kept_name, None))
            bucket[0].append(result)
            if ran_took is not None:
                bucket[1].append(ran_took)
            continue
        leg_name = leg_of(known, workflow, job, leg, line["node"], seen)
        base = check_id(workflow, leg_name, step)
        if commands:
            for cmd, end in commands:
                told = _LOCAL_COMMAND_END[end] if result is not None else None
                ident = check_id(base, cmd)
                bucket = planned.setdefault(ident, ([], [], workflow, leg_name, step, cmd))
                bucket[0].append(told)
            continue
        bucket = planned.setdefault(base, ([], [], workflow, leg_name, step, None))
        bucket[0].append(result)
        if ran_took is not None:
            bucket[1].append(ran_took)
    found: dict[str, tuple[str, float | None, str, str, str, str | None]] = {}
    for ident, (results, times, workflow, job_name, step_label, cmd) in planned.items():
        if changed or "unknown" in results:
            end = "unknown"
        elif "failed" in results:
            end = "failed"
        elif "stopped" in results:
            end = "cancelled"
        elif "skipped" in results:
            end = "skipped"
        elif None in results:
            end = "not-run"
        else:
            end = "passed"
        seconds = sum(times) if times and end in RAN else None
        found[ident] = (end, seconds, workflow, job_name, step_label, cmd)
    return found


def observed_ids(
    record,
    known: Known,
    seen: dict[str, set[str]] | None = None,  # noqa: ANN001 - a Record
) -> set[str]:
    """The id of every step the record's shapes hold, as a check of a run would be named, of
    every check a folded day holds, and of every check a local verify run planned."""
    found: set[str] = set()
    for shape in record.shapes.values():
        file = _file(shape["workflow"])
        for job_name, names in shape["jobs"]:
            job = known.job(file, job_name)
            for name in names:
                if housekeeping(name, names):
                    continue
                step = job.step(name) if job else None
                label = label_of(step, name)
                if step and step.group and step.commands:
                    found.update(check_id(file, job_name, label, c) for c in step.commands)
                else:
                    found.add(check_id(file, job_name, label))
    # and every check a folded day holds, as it was named when the day was folded
    found.update(line["check"] for line in record.folds.values() if line["kind"] == "folded-check")
    jobs_seen = seen if seen is not None else observed_jobs(record)
    for line in record.verifies.values():
        found.update(verify_outcomes(line, known, jobs_seen))
    return found


def close_checks(check: str, ids: set[str]) -> list[str]:
    return difflib.get_close_matches(check, sorted(ids), n=5, cutoff=0.6)


def _command_end(step_end: str, entry: list | None, command: str) -> tuple[str, float | None]:
    """How a command of a group step ended, and its seconds where its summary was read."""
    if step_end not in ("passed", "failed"):
        return step_end, None  # not run, cancelled: as its step
    if entry is not None and entry[2] == "read":
        for name, end, seconds in entry[4]:
            if name == command:
                return end, seconds
        return "not-run", None  # the runner did not run it
    if step_end == "passed":
        return "passed", None
    return "unknown", None


@dataclass
class Attempt:
    """One attempt's checks: id -> (end, seconds, job, step, command), and how each group step
    that ran (passed or failed) has its summary: `read`, why not, or None when not asked."""

    checks: dict[str, tuple[str, float | None, str, str, str | None]]
    summaries: list[str | None]


def outcomes(  # noqa: C901 - one attempt's steps
    file: str, steps: dict, shape: dict, group: dict | None, known: Known
) -> Attempt:
    """Every check of one attempt."""
    found: dict[str, tuple[str, float | None, str, str, str | None]] = {}
    summaries: list[str | None] = []
    ends = steps.get("conclusions")
    entries = {(entry[0], entry[1]): entry for entry in group["steps"]} if group else {}
    for place, (job_name, names) in enumerate(shape["jobs"]):
        seconds = steps["seconds"][place][1] if place < len(steps["seconds"]) else []
        job = known.job(file, job_name)
        for index, name in enumerate(names):
            if housekeeping(name, names):
                continue
            if ends is None:
                end = "passed"
            else:
                try:
                    end = STEP_ENDS.get(ends[place][1][index], "other")
                except IndexError:
                    end = "not-run"
            took = seconds[index] if index < len(seconds) else None
            step = job.step(name) if job else None
            label = label_of(step, name)
            if step and step.group and step.commands:
                entry = entries.get((job_name, name))
                if end in ("passed", "failed"):
                    summaries.append(entry[2] if entry else None)
                for command in step.commands:
                    command_end, command_took = _command_end(end, entry, command)
                    found[check_id(file, job_name, label, command)] = (
                        command_end, command_took, job_name, label, command,
                    )  # fmt: skip
            else:
                found[check_id(file, job_name, label)] = (
                    end, took if end in RAN else None, job_name, label, None,
                )  # fmt: skip
    return Attempt(found, summaries)


class _Attempts:
    """Each attempt's checks, read once."""

    def __init__(self, record, known: Known) -> None:  # noqa: ANN001 - a Record
        self.record, self.known = record, known
        self.cache: dict[tuple[int, int], Attempt | None] = {}

    def of(self, run: dict) -> Attempt | None:
        key = (run["run"], run["attempt"])
        if key not in self.cache:
            steps = self.record.steps.get(f"steps:{key[0]}:{key[1]}")
            shape = self.record.shapes.get((steps or {}).get("shape") or "")
            older = steps is not None and steps["v"] < 2 and "conclusions" not in steps  # noqa: PLR2004
            if (
                steps is None or shape is None or older
                or (steps.get("unreadable") and not steps["seconds"])
            ):  # fmt: skip
                # an older passed line does not tell a skipped step from one that passed
                self.cache[key] = None
            else:
                group = self.record.groups.get(f"group:{key[0]}:{key[1]}")
                self.cache[key] = outcomes(_file(run["workflow"]), steps, shape, group, self.known)
        return self.cache[key]


@dataclass
class Tally:
    """Check rows and what they rest on, from runs one at a time: what a report's by check
    gives over its window, and what the fold keeps of one day's runs of one workflow and
    event. `examples` collects the attempts a check failed in: for `check` only, or for
    every check when `every`."""

    attempts: _Attempts
    known_ids: dict
    verdicts: set[str]
    check: str | None = None
    every: bool = False
    rows: dict[tuple[str, str], CheckRow] = field(default_factory=dict)
    examples: dict[str, list[dict]] = field(default_factory=dict)
    parts: dict[str, tuple] = field(default_factory=dict)  # a failed check's job, step, command
    ran: Counter = field(default_factory=Counter)  # by file: runs that ran
    read: Counter = field(default_factory=Counter)  # by file: those whose steps are on record
    # (file, job) in a run whose steps were read, and listed with no step (skipped)
    jobs_seen: set[tuple[str, str]] = field(default_factory=set)
    jobs_skipped: set[tuple[str, str]] = field(default_factory=set)
    summaries: Counter = field(default_factory=Counter)  # group steps that ran, by how read

    def _row(self, identifier: str, latest: dict, parts: tuple) -> CheckRow:
        key = (identifier, latest["event"])
        row = self.rows.get(key)
        if row is None:
            file = _file(latest["workflow"])
            job, step, command = parts
            row = self.rows[key] = CheckRow(
                identifier, file, job, step, command, latest["event"],
                known=identifier in self.known_ids, verdict=latest["workflow"] in self.verdicts,
            )  # fmt: skip
        return row

    def add(self, latest: dict, held: dict[int, dict]) -> None:  # noqa: C901, PLR0912 - one run
        file = _file(latest["workflow"])
        if self.check is not None or self.every:  # every attempt it failed in, earlier ones too
            for number in sorted(held, reverse=True):
                found = self.attempts.of(held[number])
                if found is None:
                    continue
                for identifier, outcome in found.checks.items():
                    if outcome[0] != "failed" or (self.check not in (None, identifier)):
                        continue
                    self.parts.setdefault(identifier, outcome[2:])
                    self.examples.setdefault(identifier, []).append({
                        "run": latest["run"], "attempt": number,
                        "latest": number == latest["attempt"], "where": latest["event"],
                        "created": latest["created"], "ended": "failed",
                    })  # fmt: skip
        if latest["conclusion"] not in RUN_ENDS:
            return  # action_required, skipped: no step ran
        self.ran[file] += 1
        got = self.attempts.of(latest)
        if got is None:
            return
        self.read[file] += 1
        record = self.attempts.record
        steps = record.steps[f"steps:{latest['run']}:{latest['attempt']}"]
        shape = record.shapes[steps["shape"]]
        self.jobs_seen.update((file, job) for job, names in shape["jobs"] if names)
        self.jobs_skipped.update((file, job) for job, names in shape["jobs"] if not names)
        self.summaries.update(status or "not-asked" for status in got.summaries)
        for identifier, (end, seconds, job, step, command) in got.checks.items():
            if self.check is not None and identifier != self.check:
                continue
            row = self._row(identifier, latest, (job, step, command))
            if end == "unknown":
                row.unknown += 1
                continue
            bucket = "not-run" if end == "skipped" else end
            row.counts[bucket] += 1
            if seconds is not None:
                row.seconds += seconds
                row.timed += 1
            if end == "passed" and latest["attempt"] > 1:
                kind = self._passed_after(identifier, latest, held)
                if kind is not None:
                    row.later[kind] += 1

    def _passed_after(self, identifier: str, latest: dict, held: dict[int, dict]) -> str | None:
        before, missing = [], False
        for number in range(1, latest["attempt"]):
            earlier = held.get(number)
            found = self.attempts.of(earlier) if earlier else None
            if (
                found is None
                and earlier is not None
                and earlier["status"] == "completed"
                and (earlier["conclusion"] not in RUN_ENDS or earlier["conclusion"] == "success")
            ):
                continue  # it ran no step, or passed: no failure of this check to follow
            if found is None or identifier not in found.checks:
                missing = missing or found is None
                continue
            before.append(found.checks[identifier][0])
        return (
            "failed" if "failed" in before else "cancelled" if "cancelled" in before
            else "unknown" if missing or "unknown" in before else None
        )  # fmt: skip

    def add_folded_workflow(self, line: dict) -> None:
        """What a folded day's workflow line holds of its runs' steps."""
        file, held = _file(line["workflow"]), line["checks"]
        self.ran[file] += held["ran"]
        self.read[file] += held["read"]
        self.jobs_seen.update((file, job) for job in held["jobs_seen"])
        self.jobs_skipped.update((file, job) for job in held["jobs_skipped"])
        self.summaries.update({status: n for status, n in held["summaries"].items() if n})

    def add_folded_check(self, line: dict) -> None:
        """A folded day's check line: its counts, and the attempts it failed in."""
        identifier = line["check"]
        if self.check is not None and identifier != self.check:
            return
        if any(line["counts"].values()) or line["unknown"]:  # else it failed only before
            latest = {"workflow": line["workflow"], "event": line["event"]}
            row = self._row(identifier, latest, (line["job"], line["step"], line["command"]))
            row.counts.update({end: count for end, count in line["counts"].items() if count})
            row.unknown += line["unknown"]
            row.seconds += line["seconds"]
            row.timed += line["timed"]
            row.later.update({kind: count for kind, count in line["later"].items() if count})
        for run, attempt, is_latest, created in line["examples"]:
            self.examples.setdefault(identifier, []).append({
                "run": run, "attempt": attempt, "latest": is_latest, "where": line["event"],
                "created": created, "ended": "failed",
            })  # fmt: skip

    def add_verify(
        self,
        line: dict,
        known: Known | None,
        seen: dict[str, set[str]],
        wanted: set[str] | None,
    ) -> None:
        """One finished local `pnpm verify` run: its checks, each with `where: local`."""
        for ident, (end, seconds, workflow, job_name, step_label, command) in verify_outcomes(
            line, known, seen
        ).items():
            if (
                wanted is not None
                and workflow not in wanted
                and (f".github/workflows/{workflow}" not in wanted)
            ):
                continue
            if self.check is not None and ident != self.check:
                continue
            key = (ident, "local")
            row = self.rows.get(key)
            if row is None:
                verdict = (
                    workflow in self.verdicts or f".github/workflows/{workflow}" in self.verdicts
                )
                row = self.rows[key] = CheckRow(
                    ident, workflow, job_name, step_label, command, "local",
                    known=ident in self.known_ids, verdict=verdict, local=None,
                )  # fmt: skip
            if end == "unknown":
                row.unknown += 1
                continue
            bucket = "not-run" if end == "skipped" else end
            row.counts[bucket] += 1
            if seconds is not None:
                row.seconds += seconds
                row.timed += 1
            if end == "failed" and (self.check == ident or self.every):
                self.examples.setdefault(ident, []).append({
                    "run": line["run"], "where": "local", "created": line["started"],
                    "ended": "failed", "tree": line["tree"],
                })  # fmt: skip


def local_runs_in_window(record, window, wanted: set[str] | None) -> tuple[list[dict], list[str]]:  # noqa: ANN001
    """Finished local verify runs in `window` (filtered by `wanted` workflows if given), and
    the run ids of any verify runs in `window` with no end line (still going)."""
    finished: list[dict] = []
    going: list[str] = []
    ordered_runs = sorted(
        record.verifies.values(), key=lambda entry: (entry["started"], entry["run"])
    )
    for line in ordered_runs:
        started = parse_time(line["started"])
        if started is None or not window.since <= started < window.until:
            continue
        if wanted is not None and not any(
            step[0] in wanted or f".github/workflows/{step[0]}" in wanted for step in line["steps"]
        ):
            continue
        if line["status"] is None:
            going.append(line["run"])
            continue
        finished.append(line)
    return finished, going


def local_totals(finished: list[dict]) -> dict:
    """Totals over finished local verify runs in scope."""
    counts: Counter = Counter()
    for line in finished:
        status = line["status"]
        counts["cancelled" if status == "stopped" else status] += 1
    data: dict = {
        "runs": len(finished),
        "passed": counts["passed"],
        "failed": counts["failed"],
        "cancelled": counts["cancelled"],
    }
    over = counts["passed"] + counts["failed"]
    if over < MIN_RATE:
        data["rates"] = "too-few"
    else:
        data["rates"] = "given"
        data["failed_per_100_completed"] = round(100 * counts["failed"] / over, 1)
    return data


def by_check(  # noqa: C901, PLR0912, PLR0913 - the rows, what was not observed, coverage
    data: dict, record, known: Known, scan, verdicts: set[str],  # noqa: ANN001
    where: str | None, wanted: set[str] | None, check: str | None, sort: str, limit: int,
    status: str, window=None, runs_status: str = "absent",  # noqa: ANN001
) -> None:  # fmt: skip
    """Replace a report's rows with check rows, and add `not_observed` and what they rest on.
    `scan` is the report's pass over the window: its runs, and its folded days' lines."""
    seen = observed_jobs(record)
    include_local = where in (None, "local")
    known_ids = known.ids(seen, include_local=include_local) if not known.error else {}
    tally = Tally(_Attempts(record, known), known_ids, verdicts, check)
    if where != "local":
        for latest, held in scan.finished:
            tally.add(latest, held)
        days = scan.folded_days
        for line in scan.folded:
            tally.add_folded_workflow(line)
        for line in sorted(record.folds.values(), key=lambda line: line["id"]):
            if (
                line["kind"] == "folded-check" and line["day"] in days
                and (where is None or line["event"] == where)
                and (wanted is None or line["workflow"] in wanted)
            ):  # fmt: skip
                tally.add_folded_check(line)

    local_finished: list[dict] = []
    local_going: list[str] = []
    if window is not None:
        local_finished, local_going = local_runs_in_window(record, window, wanted)
    if where in (None, "local"):
        for line in local_finished:
            tally.add_verify(line, known, seen, wanted)
    if where != "local" and runs_status != "absent":
        if where is None:
            local_by_id = {
                row.check: row.local_summary()
                for row in tally.rows.values()
                if row.where == "local"
            }
        else:
            local_tally = Tally(_Attempts(record, known), known_ids, verdicts, check)
            for line in local_finished:
                local_tally.add_verify(line, known, seen, wanted)
            local_by_id = {row.check: row.local_summary() for row in local_tally.rows.values()}
        for row in tally.rows.values():
            if row.where != "local":
                row.local = local_by_id.get(row.check, "not-observed")

    rows, ran, read = tally.rows, tally.ran, tally.read

    key_of = {
        "minutes": lambda row: row.seconds,
        "failed": lambda row: row.counts["failed"],
        "runs": lambda row: row.runs,
    }[sort]
    ordered = sorted(rows.values(), key=lambda row: (row.check, row.where))
    ordered.sort(key=key_of, reverse=True)

    seen_ids = {row.check for row in rows.values()}
    not_observed = []
    for identifier, (file, job, step, _command) in sorted(known_ids.items()):
        if identifier in seen_ids or (check is not None and identifier != check):
            continue
        if wanted is not None and f".github/workflows/{file}" not in wanted and file not in wanted:
            continue
        if where == "local" or job == "local":
            why = _why_local(runs_status, len(local_finished))
        else:
            why = _why(status, file, job, where, ran, read, (tally.jobs_seen, tally.jobs_skipped))
            if "${{" in step and status != "absent":
                why = (
                    "its name holds an expression the workflow file cannot evaluate, so a run "
                    "names it otherwise and its rows go by that name"
                )
        not_observed.append({"check": identifier, "workflow": file, "why": why})

    data["rows"] = [row.to_json() for row in ordered[:limit]]
    data["not_observed"] = not_observed[:limit]
    data["more"] = {"rows": max(0, len(ordered) - limit),
                    "not_observed": max(0, len(not_observed) - limit)}  # fmt: skip
    if check is not None:
        examples = tally.examples.get(check, [])
        examples.sort(key=lambda example: (example["created"], str(example["run"])), reverse=True)
        data["examples"] = examples[:limit]
        data["more"]["examples"] = max(0, len(examples) - limit)
    coverage = data["coverage"]
    summaries = tally.summaries
    group_runs = sum(summaries.values())
    # the share of group steps that ran whose summary was read: their commands' seconds
    coverage["commands_share"] = share(summaries["read"], group_runs) if group_runs else None
    coverage["summaries_unreadable"] = {
        status: count for status, count in sorted(summaries.items())
        if status not in ("read", "not-asked")
    }  # fmt: skip
    coverage["known"] = {
        "ref": known.ref,
        "commit": known.commit,
        "checks": len(known_ids),
        "problems": known.problems,
    }
    if where in (None, "local") and window is not None:
        coverage["verify_runs"] = len(local_finished) + len(local_going)
    if where in (None, "local") and local_going:
        listed = ", ".join(local_going[:5])
        data["warnings"].append(
            f"{len(local_going)} local verify runs have no end line and are in no count "
            f"(runs {listed}{' and more' if len(local_going) > 5 else ''})"  # noqa: PLR2004
        )
    if known.error:
        coverage["known"]["error"] = known.error
        data["warnings"].append(
            f"The checks known could not be read ({known.error}), so not_observed is empty"
        )
    for problem in known.problems:
        data["warnings"].append(f"{problem}: its checks are not known")


def _why_local(runs_status: str, local_runs: int) -> str:
    if runs_status == "absent":
        return (
            "runs is absent: nothing of the window was collected "
            "(run gate-outcome-collect with sources: [runs])"
        )
    if not local_runs:
        return "no local pnpm verify run in the window"
    return f"it ran in none of the {_runs(local_runs)} local pnpm verify runs in the window"


def _why(  # noqa: PLR0913 - what was seen of a check's workflow
    status: str, file: str, job: str, where: str | None, ran: Counter, read: Counter,
    jobs: tuple[set[tuple[str, str]], set[tuple[str, str]]],
) -> str:  # fmt: skip
    if status == "absent":
        return "ci is absent: nothing of the window was collected (run gate-outcome-collect)"
    event = f" on {where}" if where else ""
    if not ran[file]:
        return f"no run of {file}{event} in the window ran a step"
    unread = ran[file] - read[file]
    if not read[file]:
        return f"the steps of {file}'s {_runs(ran[file])}{event} are not read yet"
    left = f"; the steps of {unread} more are not read yet" if unread else ""
    seen, skipped = jobs
    if (file, job) in seen:
        what = "its step was"
    elif (file, job) in skipped:
        what = "its job was skipped"
    else:
        what = "its job ran"
    runs = f"the {_runs(read[file])} of {file}{event} whose steps were read{left}"
    return f"{what} in {runs}" if what == "its job was skipped" else f"{what} in none of {runs}"


def _runs(count: int) -> str:
    return f"{count} run" if count == 1 else f"{count} runs"
