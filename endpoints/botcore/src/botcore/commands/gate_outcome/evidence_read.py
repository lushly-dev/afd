"""The record's review evidence read for a report: each finding of a merged pull request with
the decision that settles it, the checks on the state its reviewer read, its proof and its
decision; and each escape the fix commits close, with the deferred finding it was, if any.

**The checks on a finding's state** are read for the tree its reviewer read, and only the
checks for the finding's file answer: a step run from a folder is for that folder's files, any
other for the files its workflow's pull request path filters select (every file where it has
none). A local `pnpm verify` run on exactly that tree answers for every such check it planned:
a step's origin is the CI check it stands in for (`<workflow> / <leg> / <step>`, and a hook
group step's commands each `... / <command>`; a matrix job's leg is its one leg, or the one the
file or the record has seen that names the run's Node major version, else the job as written),
and a step with none is a check of its own (`local / <name>`). Several steps with one origin
are that check: `unknown` where the run changed under it (its tree at the end is another), one
was stopped or a group's summary was not read, `failed` where one failed, `not-run` where one
did not run (`unknown` while the run has no end), else `passed`. A proof recorded on the tree
with an item for the finding answers for the check it ran, by its last command: `failed` where
a `covered` check failed as expected (the check saw the defect), `unknown` otherwise, since the
proof names only the finding's own failing cases and `passed-without-the-change` allows the
check's others to fail. A command added as a check is not a check that ran on the state. Of
several answers for one check, `failed` wins, then `passed`, `unknown` and `not-run`; a
finding's own state is the same over its checks, `not-run` when nothing answers.

**Its decision** is the block's, or the standing decision file's for it (`settled_by`). A
`check-added` counts only with a `recorded` proof `failed-as-expected` on the reviewed tree:
the proof's line, from a machine's own proof record, names the run the block cites, holds the
tree and an item for the finding with that result. Anything else is `check-unproven`, and a
proof the block cites that no machine's record holds is `claimed`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta

from botcore.commands.gate_outcome.checks import Known, check_id, local_id
from botcore.commands.gate_outcome.decisions import Decisions, file_ref
from botcore.commands.gate_outcome.evidence import (
    digest_text,
    is_digest,
    resolve_command,
    resolve_covered_by,
    resolve_proof_check,
    resolve_verify_step_name,
)
from botcore.commands.gate_outcome.record import MISSING_TEST, Record, parse_time
from botcore.commands.gate_outcome.report_areas import Fix, read_fix
from botcore.commands.gate_outcome.units import REPOSITORY, Units

STATES = ("passed", "failed", "not-run", "unknown")
_PRECEDENCE = {"failed": 3, "passed": 2, "unknown": 1, "not-run": 0}
BUCKETS = ("check-added", "check-unproven", "no-check", "deferred", "open")
_DECIDED_KEYS = ("decision", "reason", "covered_by", "issue", "added", "proof")


def stronger(one: str, other: str | None) -> str:
    return one if other is None or _PRECEDENCE[one] > _PRECEDENCE[other] else other


@dataclass
class Finding:
    pr: int
    ident: str
    cls: str
    label: str | None
    files: list[str]  # `path` or `path:lines`
    file: str | None
    disposition: str
    state: dict  # decision, reason, covered_by, issue, added, proof
    tree: str | None
    merged: datetime | None
    area: str
    settled_by: str | None = None
    dated: date | None = None  # a decision's day, for a finding the record does not hold
    checks: dict[str, str] = field(default_factory=dict)
    proof_run: str | None = None  # recorded or claimed
    bucket: str | None = None
    escape: int | None = None  # the issue it was deferred to, once a fix closed it

    @property
    def defect(self) -> bool:
        return self.disposition == "valid" and self.cls != MISSING_TEST

    @property
    def summary(self) -> str:
        """The finding's own state over its checks."""
        held: str | None = None
        for result in self.checks.values():
            held = stronger(result, held)
        return held or "not-run"

    @property
    def when(self) -> datetime:
        if self.merged is not None:
            return self.merged
        day = self.dated or date(1970, 1, 1)
        return datetime(day.year, day.month, day.day, tzinfo=UTC)


@dataclass
class Escape:
    issue: int
    cls: str | None
    channel: str
    fix: Fix
    finding: Finding | None = None

    @property
    def areas(self) -> list[str]:
        return self.fix.areas


def area_of(units: Units | None, path: str | None) -> str:
    if path is None or units is None:
        return REPOSITORY
    return units.of(path) or REPOSITORY


def leg_of(  # noqa: PLR0913 - a step's origin and what tells its leg
    known: Known | None, workflow: str, job: str, leg: str | None, node: str | None,
    seen: dict[str, set[str]],
) -> str:  # fmt: skip
    """The job as a check names it: its leg; for a matrix job (null leg), its one leg, or the
    one of the legs the file or the record has seen that names this run's Node major version;
    else its name as the file writes it."""
    if leg:
        return leg
    jobs = [one for one in (known.jobs if known else []) if one.file == workflow]
    held = [one for one in jobs if one.template == job]
    if len(held) != 1:
        return job
    if held[0].pattern is None and len(held[0].legs) == 1:
        return held[0].legs[0]  # the file names its one leg
    others = {name for one in jobs if one is not held[0] for name in (*one.legs, one.template)}
    legs = held[0].names(seen.get(workflow, set()), others)  # a matrix: its legs must name
    # this run's Node, however few have been seen
    major = re.match(r"v?(\d+)\.", node or "")
    if major:
        fitting = [name for name in legs if re.search(rf"(?<!\d){major[1]}(?!\d)", name)]
        if len(fitting) == 1:
            return fitting[0]
    return job


@dataclass
class Answer:
    """What a run said of one check on a tree, and which files the check is for."""

    check: str
    result: str
    workflow: str  # the workflow whose path filters say which files it is for
    folder: str | None  # a step run from a folder is for that folder's files


def _end(results: list[str | None], changed: bool, ended: bool) -> str:
    """One check's end on a tree from its planned steps' ends (None: did not run; `unknown`: a
    group command whose summary was not read)."""
    if changed or "stopped" in results or "unknown" in results:
        return "unknown"  # the tree changed under the run, a signal stopped it, or not read
    if "failed" in results:
        return "failed"
    if "skipped" in results or None in results:
        return "not-run" if ended else "unknown"  # with no end yet, it may still be going
    return "passed"


# A group command's end, as the step's ends are read: one that did not run is None
_COMMAND_END: dict[str, str | None] = {"passed": "passed", "failed": "failed", "not-run": None,
                                       "unknown": "unknown"}  # fmt: skip


def verify_checks(
    record: Record, known: Known | None, seen: dict[str, set[str]] | None = None
) -> dict[str, list[Answer]]:
    """For each tree a verify run started on, what each check it planned did there."""
    found: dict[str, list[Answer]] = {}
    for line in record.verifies.values():
        tree = line["tree"]
        if tree is None:
            continue
        changed = line["tree_at_end"] is not None and line["tree_at_end"] != tree
        planned: dict[str, tuple[list[str | None], str, str | None]] = {}
        for workflow, job, leg, step, name, result, cwd, commands in line["steps"]:
            if job is None:  # a check of its own: still for the files its workflow is for
                kept = resolve_verify_step_name(workflow, None, name, known)
                planned.setdefault(local_id(kept), ([], workflow, cwd))[0].append(result)
                continue
            jobs = leg_of(known, workflow, job, leg, line["node"], seen or {})
            base = check_id(workflow, jobs, step)
            if commands:  # a hook group step: each command is a check (checks.py)
                for command, end in commands:
                    told = _COMMAND_END[end] if result is not None else None
                    planned.setdefault(check_id(base, command), ([], workflow, cwd))[0].append(told)
                continue
            planned.setdefault(base, ([], workflow, cwd))[0].append(result)
        held = found.setdefault(tree, [])
        for ident, (results, workflow, cwd) in planned.items():
            end = _end(results, changed, line["status"] is not None)
            held.append(Answer(ident, end, workflow, cwd))
    return found


def owns(answer: Answer, known: Known | None, path: str | None) -> bool:
    """Whether a check's answer is for a finding's file: a step run from a folder is for the
    files in it; any other for the files its workflow's path filters select."""
    if path is None:
        return False
    if answer.folder is not None:
        return under(path, answer.folder)
    if known is None:
        return True  # no path filters known: every file
    return known.owns(answer.workflow, path)


def proof_check(
    line: dict, known: Known | None, seen: dict[str, set[str]] | None = None
) -> str | None:
    """The check a proof ran, as a known check's id where its last command is one, else as
    the proof names it when it resolves against the default branch's known checks."""
    named = line["check"]
    if not named or named.startswith("command:") or is_digest(named):
        return None
    resolved = resolve_proof_check(named, known, seen)
    if resolved is None or resolved.startswith("command:") or is_digest(resolved):
        return None
    workflow = resolved.split(" (", 1)[0]
    last = line["steps"][-1] if line["steps"] else None
    for job in known.jobs if known and last else []:
        if job.file != workflow:
            continue
        for step in job.steps:
            if last in (step.command, step.label) and not step.group:
                return check_id(job.file, job.legs[0] if job.legs else job.template, step.label)
    return resolved


def proof_answer(item: dict) -> str | None:
    """What a proof's item says of the check it ran on the finding's tree, if anything: a
    `covered` check that failed as expected saw the defect; anything else that ran cannot say
    whether the check's other cases passed (a proof names only the finding's own failing cases,
    and `passed-without-the-change` includes other cases failing)."""
    if item["kind"] != "tests" or item["result"] == "could-not-replay":
        return None
    if item["covered"] and item["result"] == "failed-as-expected":
        return "failed"
    return "unknown"


def proof_checks(
    record: Record, known: Known | None, seen: dict[str, set[str]] | None = None
) -> dict[tuple[str, str], dict[str, str]]:
    """For each (tree, finding) a proof ran for, its check and what the proof says of it."""
    found: dict[tuple[str, str], dict[str, str]] = {}
    for line in record.proofs.values():
        ident = proof_check(line, known, seen)
        if line["source"] != "review" or ident is None:
            continue
        for item in line["items"]:
            answer = proof_answer(item)
            if answer is None or item["finding"] is None:
                continue
            held = found.setdefault((line["tree"], item["finding"]), {})
            held[ident] = stronger(answer, held.get(ident))
    return found


def proof_state(  # noqa: PLR0911, PLR0913 - one check per fact a citation must match
    record: Record, proof: object, *, tree: str | None, finding: str | None,
    added: object = None, covered: bool = False, commit: str | None = None,
    source: str = "review", covered_by: object = None,
) -> str | None:  # fmt: skip
    """`recorded` when a machine's proof line holds the run a citation names, of its source,
    on its tree (or commit), with an item for that finding (or, for a decision's example, for
    none) of the same check (the test files or the command added, or a `covered` reason's) and
    that result; `claimed` for any other citation, one whose run is no proof record's included;
    None with no citation."""
    if not isinstance(proof, dict):
        return None
    line = record.proofs.get(f"proof:{proof.get('run')}") if proof.get("run") else None
    if line is None or line["source"] != source:
        return "claimed"
    if (tree is None and commit is None) or (tree is not None and line["tree"] != tree):
        return "claimed"
    if commit is not None and line["commit"] != commit:
        return "claimed"
    for item in line["items"]:
        if item["finding"] != finding or item["result"] != proof.get("result"):
            continue
        if item["covered"] != covered:
            continue
        if isinstance(added, dict) and "command" in added:
            if item["kind"] == "command" and _same_command(item.get("command"), added["command"]):
                return "recorded"
        elif isinstance(added, dict) and "tests" in added:
            if item["kind"] == "tests" and set(item.get("tests") or []) == set(added["tests"]):
                return "recorded"
        elif covered and item["kind"] == "tests" and _covers(covered_by, item.get("tests") or []):
            return "recorded"
    return "claimed"


def _same_command(one: object, other: object) -> bool:
    """Whether a proof item's command matches an added command, allowing either side to be
    kept as its deterministic digest token."""
    if not isinstance(one, str) or not isinstance(other, str):
        return False
    return one == other or one == digest_text(other) or digest_text(one) == other


def _covers(covered_by: object, tests: list[str]) -> bool:
    """Whether a `covered` proof ran the check its reason names: `covered_by` is the test files
    the proof ran, comma-separated (findings-proof.md); one that names no files (a check's id,
    which the proof cannot run) is taken on the proof's own word. An unresolved free-text
    digest never matches."""
    if not isinstance(covered_by, str) or is_digest(covered_by):
        return False
    parts = [part.strip() for part in covered_by.split(",")]
    if not parts or any(" / " in part or " " in part or not part for part in parts):
        return True
    return set(parts) == set(tests)


@dataclass
class Evidence:
    findings: list[Finding] = field(default_factory=list)  # every finding the record or a
    # decision file holds, in or out of the window
    escapes: list[Escape] = field(default_factory=list)  # in the window
    escapes_all: list[Escape] = field(default_factory=list)  # whatever their day
    fixes: list[Fix] = field(default_factory=list)  # fix commits in the window
    warnings: list[str] = field(default_factory=list)


def _apply(finding: Finding, sets: dict, entry_id: str, warnings: list[str]) -> None:
    if sets["disposition"] == "declined" and finding.label == "blocker":
        warnings.append(
            f"Decision {entry_id} declines a blocker (#{finding.pr} finding {finding.ident}), "
            "which findings.mjs refuses: the block's state is kept"
        )
        return
    finding.cls, finding.disposition = sets["class"], sets["disposition"]
    finding.state = {key: sets[key] for key in _DECIDED_KEYS if key in sets}
    finding.settled_by = entry_id


def read_evidence(  # noqa: C901, PLR0912, PLR0913, PLR0915 - one pass over the record
    record: Record, decisions: Decisions, units: Units | None, known: Known | None,
    since: datetime, until: datetime, seen: dict[str, set[str]] | None = None,
) -> Evidence:  # fmt: skip
    out = Evidence()
    settled = decisions.findings()
    used: set[tuple[int, str]] = set()
    on_tree = verify_checks(record, known, seen)
    proved = proof_checks(record, known, seen)
    for line in sorted(record.reviews.values(), key=lambda line: line["pr"]):
        if line["status"] != "reviewed":
            continue
        trees = {number: tree for number, tree, _, _ in line["passes"]}
        for raw in line["findings"]:
            raw_state = {key: raw[key] for key in _DECIDED_KEYS if key in raw}
            added = raw_state.get("added")
            if isinstance(added, dict) and isinstance(added.get("command"), str):
                raw_state["added"] = {"command": resolve_command(added["command"], known, seen)}
            if isinstance(raw_state.get("covered_by"), str):
                raw_state["covered_by"] = resolve_covered_by(raw_state["covered_by"], known, seen)
            finding = Finding(
                pr=line["pr"], ident=raw["id"], cls=raw["class"], label=raw["label"],
                files=[f"{raw['file']}:{raw['lines']}" if raw["lines"] else raw["file"]],
                file=raw["file"], disposition=raw["disposition"],
                state=raw_state,
                tree=trees.get(raw["pass"]), merged=parse_time(line["merged"]),
                area=area_of(units, raw["file"]),
            )  # fmt: skip
            entry = settled.get((line["pr"], raw["id"]))
            if entry is not None:
                used.add((line["pr"], raw["id"]))
                _apply(finding, entry.data["sets"], entry.id, out.warnings)
            out.findings.append(finding)
    for key, entry in sorted(settled.items()):
        if key in used:
            continue
        refs = [ref for one in entry.data["files"] if (ref := file_ref(one)) is not None]
        sets = entry.data["sets"]
        finding = Finding(
            pr=key[0], ident=key[1], cls=sets["class"], label=None,
            files=list(entry.data["files"]), file=refs[0][0] if refs else None,
            disposition=sets["disposition"],
            state={k: sets[k] for k in _DECIDED_KEYS if k in sets}, tree=None, merged=None,
            area=area_of(units, refs[0][0] if refs else None), settled_by=entry.id,
            dated=entry.day,
        )  # fmt: skip
        if any(line["pr"] == key[0] for line in record.reviews.values()):
            out.warnings.append(
                f"Decision {entry.id} settles #{key[0]} finding {key[1]}, which that pull "
                "request's block does not hold"
            )
        out.findings.append(finding)
    for finding in out.findings:
        if finding.tree is not None:
            for ident, result in proved.get((finding.tree, finding.ident), {}).items():
                finding.checks[ident] = stronger(result, finding.checks.get(ident))
            for answer in on_tree.get(finding.tree, []):
                if owns(answer, known, finding.file):
                    held = finding.checks.get(answer.check)
                    finding.checks[answer.check] = stronger(answer.result, held)
        proof = finding.state.get("proof")
        finding.proof_run = proof_state(
            record, proof, tree=finding.tree, finding=finding.ident,
            added=finding.state.get("added"), covered=finding.state.get("reason") == "covered",
            covered_by=finding.state.get("covered_by"),
        )  # fmt: skip
        if not finding.defect:
            continue
        decision = finding.state.get("decision", "open")
        if decision == "check-added":
            counted = finding.proof_run == "recorded" and proof.get("result") == (  # type: ignore[union-attr]
                "failed-as-expected"
            )
            decision = "check-added" if counted else "check-unproven"
        finding.bucket = decision
    corrected = decisions.found_by()
    by_issue: dict[int, Escape] = {}  # in the window
    every: dict[int, Escape] = {}  # whatever their day, for what came after a decision
    for line in sorted(record.commits.values(), key=lambda line: line["landed"]):
        landed = parse_time(line["landed"])
        if landed is None or line["type"] != "fix":
            continue
        entry = corrected.get(line["sha"])
        if entry is not None:
            fixed = [[one["channel"], one["class"], one.get("issue")]
                     for one in entry.data["lines"]]  # fmt: skip
            line = {**line, "found_by": fixed}  # noqa: PLW2901 - the corrected line
        fix = read_fix(line)
        if fix is None:
            continue
        inside = since <= landed < until
        if inside:
            out.fixes.append(fix)
        for issue in fix.escapes or []:
            channel, cls = fix.found(issue)
            every[issue] = Escape(issue, cls, channel, fix)  # the newest fix wins
            if inside:
                by_issue[issue] = Escape(issue, cls, channel, fix)
    deferred = {
        finding.state["issue"]: finding
        for finding in out.findings
        if finding.bucket == "deferred" and isinstance(finding.state.get("issue"), int)
    }
    for found, kept in ((by_issue, out.escapes), (every, out.escapes_all)):
        for issue, escape in sorted(found.items()):
            named = deferred.get(issue)
            if named is not None:
                escape.finding, named.escape = named, issue
                escape.cls = escape.cls or named.cls
                if escape.channel == "absent":  # no line says how: a reviewer found it
                    escape.channel = "review"
            kept.append(escape)
    return out


def in_window(finding: Finding, since: datetime, until: datetime) -> bool:
    return finding.merged is not None and since <= finding.merged < until


def under(path: str, area: str) -> bool:
    return area == path or path.startswith(area.rstrip("/") + "/")


def finding_checks(finding: Finding) -> set[str]:
    """Every check a finding names: those on its state, the one added, the one covering it."""
    named = set(finding.checks)
    added = finding.state.get("added")
    if isinstance(added, dict):
        if added.get("command"):
            named.add(added["command"])
        named.update(added.get("tests") or [])
    if finding.state.get("covered_by"):
        named.add(finding.state["covered_by"])
    return named


def age_days(finding: Finding, now: datetime) -> int:
    return max((now - finding.when) // timedelta(days=1), 0)


def finding_example(
    finding: Finding, record: Record, repo: str, now: datetime, limit: int = 75
) -> dict:
    data: dict = {
        "kind": "finding",
        "pull_request": finding.pr,
        "finding": int(finding.ident),
        "class": finding.cls,
        "area": finding.area,
        "files": finding.files,
        "url": f"https://github.com/{repo}/pull/{finding.pr}",
        "merged": finding.merged.isoformat() if finding.merged else None,
        "age_days": age_days(finding, now),
        "tree": finding.tree,
        "label": finding.label,
        "disposition": finding.disposition,
        "checks_on_state": [
            {"check": ident, "result": result}
            for ident, result in sorted(finding.checks.items())[:limit]
        ],
        "state": finding.summary,
    }
    if len(finding.checks) > limit:
        data["checks_more"] = len(finding.checks) - limit
    if finding.bucket is not None:
        data["decision"] = finding.bucket
    state = finding.state
    for key in ("added", "reason", "covered_by", "issue"):
        if key in state:
            data[key] = state[key]
    if "issue" in state:
        held = record.issues.get(f"issue:{state['issue']}")
        data["issue_state"] = held["state"] if held else None
    proof = state.get("proof")
    if isinstance(proof, dict):
        data["proof"], data["proof_run"] = proof.get("result"), finding.proof_run
    elif "proof" in state:
        data["proof"] = None
    if finding.settled_by:
        data["settled_by"] = finding.settled_by
    if finding.escape is not None:
        data["escape"] = finding.escape  # the issue a fix closed: an escape found by review
    return data


def escape_example(escape: Escape) -> dict:
    line = escape.fix.line
    data: dict = {
        "kind": "escape",
        "issue": escape.issue,
        "class": escape.cls,
        "found_by": escape.channel,
        "pull_request": line["pr"],
        "commit": line["sha"][:12],
        "landed": line["landed"],
        "areas": escape.areas,
    }
    if escape.finding is not None:
        data["finding"] = {"pull_request": escape.finding.pr, "finding": int(escape.finding.ident)}
    return data


def seen_checks(evidence: Evidence, decisions: Decisions) -> set[str]:
    """Every check the evidence and the decisions name, for a `check` filter."""
    named: set[str] = set()
    for finding in evidence.findings:
        named |= finding_checks(finding)
    for entry in decisions.entries:
        added = entry.data.get("added")
        if isinstance(added, dict):
            if added.get("command"):
                named.add(added["command"])
            named.update(added.get("tests") or [])
        target = entry.data.get("target")
        if isinstance(target, dict) and "workflow" in target:
            for key in ("workflow", "job", "check"):
                if isinstance(target.get(key), str):
                    named.add(target[key])
    return {name for name in named if name}
