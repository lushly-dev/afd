"""`gate-outcome-report` by class and by decision (evidence_read.py reads the record for them).

**By class.** The population is merged, reviewed pull requests: a finding on a change that was
abandoned is in no count. One row for each class (asked for one class, each area it has), from
the findings of pull requests merged in the window and the escapes the window's fix commits
close: the findings (every disposition), the `valid` ones with what the checks had done on the
state each was made on, the decisions (`check-added` only with a recorded proof that failed as
expected, else `check-unproven`), the proofs and whether each is `recorded` or only `claimed`,
and the escapes of that class, whether or not a reviewer ever reported one. What got through
is the valid findings the checks had `passed` and the escapes, a deferred finding whose issue
a fix closed counted once; the classes that got through most come first. `later` is what came
after the row's first check added: its findings and escapes since. With any filter,
`examples` list the findings and escapes themselves, what got through first, newest first, and
with `decision` or `pull_request`, after them, the earlier answers of that kind however old
(`days` bounds the counts, not the decisions). `decision` and `check` narrow to findings, so no
escape is listed with them; `pull_request` keeps the escapes its fix closed or its deferred
finding was. A deferred finding's escape is listed once, as that finding.

**By decision.** Each decision file at the default branch's tip, newest first, whatever its
date, with what came after it: for a check added for a class in an area, its examples' proofs
(`recorded` or `claimed`) and the findings and escapes of that class in that area since its
day. A decision is `holding` until a later one replaces it (`superseded`), and `due` once its
day to look again has come.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.gate_outcome.decisions import Decisions, Entry, file_ref
from botcore.commands.gate_outcome.evidence_read import (
    BUCKETS,
    STATES,
    Escape,
    Evidence,
    Finding,
    area_of,
    escape_example,
    finding_checks,
    finding_example,
    in_window,
    proof_state,
    under,
)
from botcore.commands.gate_outcome.record import (
    DISPOSITIONS,
    MISSING_TEST,
    PROOF_RESULTS,
    Record,
)
from botcore.commands.gate_outcome.report_areas import main_coverage
from botcore.commands.gate_outcome.units import Units

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.checks import Known
    from botcore.commands.gate_outcome.report_decisions import DecisionTracker

MIN_RATE = 10  # valid findings a rate needs (the plan: no rate on fewer than 10 findings)
NOT_SEEN = (
    "Findings on pull requests that were closed without merging",
    "Defects no reviewer reported and no fix commit closed an issue for",
    "A proof run on another machine whose record is not in the shared folder: it reads as claimed",
    "Commands, covering checks and local step names not known at the default branch's tip are "
    "kept as digests (digest:<hex>)",
)


@dataclass
class ClassRow:
    cls: str
    area: str | None = None
    findings: list[Finding] = field(default_factory=list)  # every disposition, no request
    escapes: list[Escape] = field(default_factory=list)
    main: bool = True  # whether the window's fix commits are on record, so escapes are known

    @property
    def valid(self) -> list[Finding]:
        return [finding for finding in self.findings if finding.defect]

    def got(self) -> set[tuple]:
        """What got through: valid findings the checks had passed, and escapes, once each."""
        keys: set[tuple] = {("escape", escape.issue) for escape in self.escapes}
        for finding in self.valid:
            if finding.summary == "passed":
                key = ("escape", finding.escape) if finding.escape is not None else (
                    "finding", finding.pr, finding.ident
                )  # fmt: skip
                keys.add(key)
        return keys

    def later(self) -> dict | None:
        added = [f.when for f in self.valid if f.bucket == "check-added" and f.merged is not None]
        if not added:
            return None
        first = min(added)
        return {
            "findings": sum(f.merged is not None and f.merged > first for f in self.valid),
            "escapes": sum(parse_landed(e) > first for e in self.escapes) if self.main else None,
        }

    def to_json(self) -> dict:
        valid = self.valid
        states = Counter(finding.summary for finding in valid)
        passed = states["passed"]
        proofs = Counter(
            finding.state["proof"]["result"]
            for finding in valid
            if isinstance(finding.state.get("proof"), dict)
        )
        runs = Counter(finding.proof_run for finding in valid if finding.proof_run)
        data: dict = {"class": self.cls}
        if self.area is not None:
            data["area"] = self.area
        data.update({
            "findings": len(self.findings),
            "valid": len(valid),
            "dispositions": dict(Counter(f.disposition for f in self.findings)),
            "checks_on_state": {state: states[state] for state in STATES},
            "findings_passed": passed,
            "escapes": len(self.escapes) if self.main else None,
            "got_through": len(self.got()),
            "decisions": {bucket: sum(f.bucket == bucket for f in valid) for bucket in BUCKETS},
            "proofs": {result: proofs[result] for result in PROOF_RESULTS},
            "proof_runs": {"recorded": runs["recorded"], "claimed": runs["claimed"]},
            "later": self.later(),
        })  # fmt: skip
        data["dispositions"] = {d: data["dispositions"].get(d, 0) for d in DISPOSITIONS}
        if len(valid) < MIN_RATE:
            data["rates"] = "too-few"
        else:
            data["rates"] = "given"
            data["passed_per_100_valid"] = round(100 * passed / len(valid), 1)
        return data


def parse_landed(escape: Escape) -> datetime:
    return escape.fix.landed


@dataclass
class Scope:
    finding_class: str | None
    area: str | None
    check: str | None
    decision: str | None
    pull_request: int | None

    @property
    def findings_only(self) -> bool:
        return self.check is not None or self.decision is not None or self.pull_request is not None

    @property
    def narrowed(self) -> bool:
        return any(value is not None for value in (self.finding_class, self.area, self.check,
                                                    self.decision, self.pull_request))  # fmt: skip

    def finding(self, finding: Finding) -> bool:
        if self.finding_class is not None and finding.cls != self.finding_class:
            return False
        if self.area is not None and not under(finding.area, self.area):
            return False
        if self.check is not None and self.check not in finding_checks(finding):
            return False
        if self.decision is not None and finding.bucket != self.decision:
            return False
        return self.pull_request is None or finding.pr == self.pull_request

    def escape(self, escape: Escape) -> bool:
        if self.check is not None or self.decision is not None or escape.cls is None:
            return False
        if self.pull_request is not None and self.pull_request not in (
            escape.fix.line["pr"], escape.finding.pr if escape.finding else None,
        ):  # fmt: skip
            return False
        if self.finding_class is not None and escape.cls != self.finding_class:
            return False
        return self.area is None or any(under(area, self.area) for area in escape.areas)


def by_class(  # noqa: C901, PLR0913 - one report
    data: dict, record: Record, evidence: Evidence, scope: Scope, window, limit: int,
    now: datetime, repo: str, main: bool = True,
) -> str:  # fmt: skip
    """Fill `data` with the rows by class; the answer's reasoning."""
    since, until = window.since, window.until
    reviewed = {
        line["pr"]
        for line in record.reviews.values()
        if line["status"] == "reviewed" and _merged_in(line, since, until)
    }
    mine = [f for f in evidence.findings if in_window(f, since, until) and f.pr in reviewed]
    chosen = [f for f in mine if f.cls != MISSING_TEST and scope.finding(f)]
    escapes = [escape for escape in evidence.escapes if scope.escape(escape)]
    by_area = scope.finding_class is not None
    rows: dict[tuple, ClassRow] = {}
    for finding in chosen:
        key = (finding.cls, finding.area if by_area else None)
        rows.setdefault(key, ClassRow(*key, main=main)).findings.append(finding)
    for escape in escapes:
        assert escape.cls is not None  # an escape of no class is in no row (Scope.escape)
        for place in escape.areas if by_area else [None]:
            if place is not None and scope.area is not None and not under(place, scope.area):
                continue
            key = (escape.cls, place)
            rows.setdefault(key, ClassRow(*key, main=main)).escapes.append(escape)
    ordered = sorted(rows.values(), key=lambda row: (row.cls, row.area or ""))
    ordered.sort(key=lambda row: (len(row.got()), len(row.valid)), reverse=True)
    shown = ordered[:limit]
    data["rows"] = [row.to_json() for row in shown]
    data["more"] = {"rows": len(ordered) - len(shown)}
    whole = ClassRow("all", None, chosen, escapes, main)
    requests = [f for f in mine if f.cls == MISSING_TEST and scope.finding(f)] if not (
        scope.finding_class or scope.decision or scope.check
    ) else []  # fmt: skip
    pulls = reviewed if not scope.narrowed else {f.pr for f in chosen}
    counts = Counter(finding.disposition for finding in chosen)
    data["totals"] = {
        "pull_requests": len(pulls),
        "findings": len(chosen),
        **{disposition: counts[disposition] for disposition in DISPOSITIONS},
        MISSING_TEST: len(requests),
        "findings_passed": sum(f.summary == "passed" for f in whole.valid),
        "escapes": len(escapes) if main else None,
        "got_through": len(whole.got()),
        "decisions": {bucket: sum(f.bucket == bucket for f in whole.valid) for bucket in BUCKETS},
    }
    if main and not scope.findings_only and scope.finding_class is None:
        # the escapes whose class no Found-by line or deferred finding gives
        data["totals"]["escapes_unclassed"] = sum(
            escape.cls is None
            and (scope.area is None or any(under(area, scope.area) for area in escape.areas))
            for escape in evidence.escapes
        )
    if scope.narrowed:
        examples = _examples(evidence, scope, chosen, escapes, since, until, record, repo, now,
                             limit)  # fmt: skip
        data["examples"] = examples[:limit]
        data["more"]["examples"] = len(examples) - len(data["examples"])
    return (
        f"{len(chosen)} findings of {len(pulls)} reviewed pull requests and {len(escapes)} "
        f"escapes in {len(ordered)} rows from {window.first} to {window.last}"
    )


def _merged_in(line: dict, since: datetime, until: datetime) -> bool:
    from botcore.commands.gate_outcome.record import parse_time

    merged = parse_time(line["merged"])
    return merged is not None and since <= merged < until


def _examples(  # noqa: PLR0913 - the scope's lists
    evidence: Evidence, scope: Scope, chosen: list[Finding], escapes: list[Escape],
    since: datetime, until: datetime, record: Record, repo: str, now: datetime, limit: int,
) -> list[dict]:  # fmt: skip
    """What got through first, then the rest, each newest first; then the earlier answers."""
    items: list[tuple[bool, datetime, dict]] = []
    for finding in chosen:
        if finding.defect:  # a finding whose escape it was got through, whatever its checks did
            got = finding.summary == "passed" or finding.escape is not None
            items.append((got, finding.when, finding_example(finding, record, repo, now, limit)))
    earlier: list[Finding] = []
    if scope.decision is not None or scope.pull_request is not None:
        earlier = [
            finding
            for finding in evidence.findings
            if finding.defect and not in_window(finding, since, until) and scope.finding(finding)
            and (finding.merged is None or finding.merged < since)
        ]  # fmt: skip
        earlier.sort(key=lambda finding: finding.when, reverse=True)
    shown = {(f.pr, f.ident) for f in [*chosen, *earlier]}
    for escape in escapes:  # a deferred finding's escape is listed as that finding, once
        if escape.finding is not None and (escape.finding.pr, escape.finding.ident) in shown:
            continue
        items.append((True, escape.fix.landed, escape_example(escape)))
    items.sort(key=lambda item: (item[0], item[1]), reverse=True)
    out = [item[2] for item in items]
    return out + [finding_example(finding, record, repo, now, limit) for finding in earlier]


# ── By decision ─────────────────────────────────────────────────────────────


def _about_area(entry: Entry, area: str, units: Units | None, record: Record) -> bool:
    data = entry.data
    files = [ref[0] for one in data["files"] if (ref := file_ref(one)) is not None]
    if any(under(path, area) or under(area_of(units, path), area) for path in files):
        return True
    if entry.kind == "check-added":
        target = data["target"]["area"]
        return under(target, area) or under(area, target)
    if entry.kind == "found-by":
        line = record.commits.get(f"commit:{data['target']['commit']}")
        return line is not None and any(under(unit, area) for unit in line["units"])
    return False


def _about_check(entry: Entry, check: str) -> bool:
    data = entry.data
    added = data.get("added") if entry.kind == "check-added" else data.get("sets", {}).get("added")
    if isinstance(added, dict) and check in (added.get("command"), *(added.get("tests") or [])):
        return True
    if entry.kind == "finding":
        return data["sets"].get("covered_by") == check
    target = data.get("target")
    if isinstance(target, dict) and "workflow" in target:
        if check in (target.get("check"), target.get("job"), target.get("workflow")):
            return True
        prefix = f"{target['workflow']} / "
        if check.startswith(prefix) and target.get("check") is None:
            tjob = target.get("job")
            if tjob is None:
                return True
            job_part = check[len(prefix) :].split(" / ", 1)[0]
            if job_part == tjob or job_part.startswith(f"{tjob} ("):
                return True
    return False


def decision_row(  # noqa: PLR0913 - one decision and what came after
    entry: Entry, record: Record, evidence: Evidence, units: Units | None, today: date,
    found: dict[tuple[int, str], Finding], now: datetime | None = None,
    tracker: DecisionTracker | None = None,
) -> dict:  # fmt: skip
    data = entry.data
    row: dict = {
        "decision": entry.id,
        "kind": entry.kind,
        "date": data["date"],
        "days_since": (today - entry.day).days,
        "target": data["target"],
        "files": data["files"],
        "look_again": data["look_again"],
        "due": data["look_again"] <= today.isoformat(),
        "state": "holding" if entry.standing else "superseded",
        "replaces": data.get("replaces"),
    }
    if data.get("replaces"):
        row["supersedes"] = data["replaces"]
    if not entry.standing:
        row["replaced_by"] = entry.replaced_by
        row["superseded_by"] = entry.replaced_by
    if entry.kind == "check-added":
        examples = data["examples"]
        results = Counter((one.get("proof") or {}).get("result") or "none" for one in examples)
        runs = Counter(
            state
            for one in examples
            if (
                state := proof_state(
                    record,
                    one.get("proof"),
                    tree=one.get("tree") or (_tree_of(found, one) if "issue" not in one else None),
                    finding=None,
                    added=data["added"],
                    commit=one.get("commit"),
                    source="example",
                )
            )
            is not None  # fmt: skip
        )
        row.update(
            added=data["added"],
            examples=len(examples),
            proofs={result: results[result] for result in (*PROOF_RESULTS, "none")},
            proof_runs={"recorded": runs["recorded"], "claimed": runs["claimed"]},
            later=_later(data["target"], entry.day, evidence, _main_read(record, entry.day, now)),
        )
    elif entry.kind == "finding":
        sets = data["sets"]
        row["sets"] = sets
        held = found.get((data["target"]["pull_request"], data["target"]["finding"]))
        if isinstance(sets.get("proof"), dict):
            row["proof_run"] = proof_state(
                record, sets["proof"], tree=held.tree if held else None,
                finding=data["target"]["finding"], added=sets.get("added"),
                covered=sets.get("reason") == "covered", covered_by=sets.get("covered_by"),
            )  # fmt: skip
        row["on_record"] = held is not None and held.merged is not None
    elif entry.kind == "found-by":
        row["lines"] = data["lines"]
        row["on_record"] = f"commit:{data['target']['commit']}" in record.commits
    else:
        if entry.kind == "kept" and entry.standing:
            row["state"] = "kept"
        if "schedule" in data:
            row["schedule"] = data["schedule"]
        if "approved" in data:
            row["approved"] = data["approved"]
        if isinstance(data.get("replay"), dict):
            row["replay"] = data["replay"]
        if tracker is not None:
            tracker.enrich(entry, row)
    return row


def _main_read(record: Record, day: date, now: datetime | None) -> bool:
    """Whether every fix commit from the day after `day` to now is on record with GitHub's
    answer, so the escapes since then can be counted."""
    if now is None:
        return True
    after = datetime(day.year, day.month, day.day, tzinfo=UTC) + timedelta(days=1)
    if after >= now:
        return True
    return main_coverage(record, after, now, now).status == "read"


def _tree_of(found: dict[tuple[int, str], Finding], example: dict) -> str | None:
    """A finding example's reviewed tree where the decision leaves it out: the finding's own."""
    held = found.get((example.get("pull_request"), example.get("finding")))  # type: ignore[arg-type]
    return held.tree if held else None


def _later(target: dict, day: date, evidence: Evidence, main: bool) -> dict:
    """The findings and escapes of the class in the area from the day after `day` on."""
    after = datetime(day.year, day.month, day.day, tzinfo=UTC) + timedelta(days=1)
    cls, area = target["class"], target["area"]
    findings = sum(
        f.defect and f.cls == cls and under(f.area, area) and f.merged is not None
        and f.merged >= after
        for f in evidence.findings
    )  # fmt: skip
    escapes = sum(
        e.cls == cls and any(under(a, area) for a in e.areas) and e.fix.landed >= after
        for e in evidence.escapes_all
    )  # fmt: skip
    return {"findings": findings, "escapes": escapes if main else None}


def by_decision(  # noqa: PLR0913 - one report
    data: dict, record: Record, evidence: Evidence, decisions: Decisions, units: Units | None,
    area: str | None, check: str | None, due: bool | None, limit: int, now: datetime,
    root: Path | None = None, known: Known | None = None, window=None,  # noqa: ANN001
    include_undecided: bool = True,
) -> str:  # fmt: skip
    """Fill `data` with a row for each decision, newest first; the answer's reasoning."""
    from botcore.commands.gate_outcome.report_decisions import DecisionTracker, find_undecided

    today = now.date()
    found = {(f.pr, f.ident): f for f in evidence.findings}
    tracker = DecisionTracker(root, record, known, decisions, now)
    entries = sorted(decisions.entries, key=lambda entry: entry.id)
    entries.sort(key=lambda entry: entry.data["date"], reverse=True)
    rows = []
    for entry in entries:
        if area is not None and not _about_area(entry, area, units, record):
            continue
        if check is not None and not _about_check(entry, check):
            continue
        row = decision_row(entry, record, evidence, units, today, found, now, tracker=tracker)
        if due is not None and row["due"] != due:
            continue
        rows.append(row)
    shown = rows[:limit]
    data["rows"] = shown
    data["more"] = {"rows": len(rows) - len(shown)}
    undecided = (
        find_undecided(root, decisions, window.since, window.until)
        if include_undecided and root is not None and window is not None
        else []
    )
    if check is not None:
        wf_prefix = check.split(" / ", 1)[0]
        undecided = [item for item in undecided if item["workflow"] == wf_prefix]
    data["undecided"] = undecided[:limit]
    if len(undecided) > limit:
        data["more"]["undecided"] = len(undecided) - limit
    kinds = Counter(row["kind"] for row in rows)
    data["totals"] = {
        "decisions": len(rows),
        "kinds": dict(sorted(kinds.items())),
        "holding": sum(row["state"] == "holding" for row in rows),
        "kept": sum(row["state"] == "kept" for row in rows),
        "contradicted": sum(row["state"] == "contradicted" for row in rows),
        "superseded": sum(row["state"] == "superseded" for row in rows),
        "due": sum(row["due"] for row in rows),
        "undecided": len(undecided),
    }
    return f"{len(rows)} decisions at {decisions.ref or 'no default branch'}, newest first"
