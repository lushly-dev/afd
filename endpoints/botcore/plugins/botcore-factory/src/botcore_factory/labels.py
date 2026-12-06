"""Triage label rules, ported from AFD's ``scripts/issue-labels.mjs``.

The two implementations share their rules and their messages word for word;
``tests/test_labels.py`` carries the JavaScript tests' cases so they keep agreeing. The rules
read the label definitions the repository adapter names (AFD's ``.github/labels.json``).
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import Any

TRIAGE = "status:triage"
PLANNED = "status:planned"
IN_PROGRESS = "status:in-progress"
DEFERRED = "status:deferred"
STATUSES = (TRIAGE, PLANNED, IN_PROGRESS, DEFERRED)
P0 = "priority:0"
P1 = "priority:1"
EXPERT = "execution:expert-escalation"
NEEDS_DECISION = "needs:decision"
NEEDS_OWNER = (NEEDS_DECISION, "needs:operator")
NOT_PLANNABLE = (NEEDS_DECISION, "needs:operator", "blocked")
BREAKING = "breaking"
WINDOWS_FILE = "scripts/release/major-windows.json"

#: Every label a rule names; the tests keep each one defined and current in the file.
RULE_LABELS = (*STATUSES, P0, P1, "risk:high", "risk:medium", EXPERT, *NOT_PLANNABLE, BREAKING)

_COLOR = re.compile(r"[0-9a-fA-F]{6}")


class DefinitionsError(ValueError):
    """The label definitions file is missing or malformed."""


def parse_definitions(text: str) -> list[dict[str, Any]]:
    """Parse and validate the definitions file text."""
    try:
        entries = json.loads(text)
    except ValueError as exc:
        raise DefinitionsError(f"labels.json is not JSON: {exc}") from exc
    if not isinstance(entries, list):
        raise DefinitionsError("labels.json must be a list of labels.")
    seen: set[str] = set()
    for entry in entries:
        name = entry.get("name") if isinstance(entry, dict) else None
        if not isinstance(name, str) or name == "":
            raise DefinitionsError("A label has no name.")
        if name in seen:
            raise DefinitionsError(f"Label {name} is defined twice.")
        seen.add(name)
        if not _COLOR.fullmatch(str(entry.get("color"))):
            raise DefinitionsError(f"{name}: bad color.")
        if not isinstance(entry.get("description"), str):
            raise DefinitionsError(f"{name}: no description.")
    return entries


def load_definitions(path: Path) -> list[dict[str, Any]]:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise DefinitionsError(f"Cannot read {path.name}: {exc.strerror or exc}") from exc
    return parse_definitions(text)


@dataclass(frozen=True)
class _Facts:
    names: frozenset[str]
    assigned: bool
    statuses: tuple[str, ...]
    executions: tuple[str, ...]
    unknown: tuple[str, ...]
    legacy: tuple[str, ...]

    def has(self, name: str) -> bool:
        return name in self.names


def _facts(labels: Iterable[str], assigned: bool, definitions: list[dict[str, Any]]) -> _Facts:
    ordered = list(dict.fromkeys(labels))  # Insertion order, as a JavaScript Set keeps it.
    defined = {entry["name"]: entry for entry in definitions}
    return _Facts(
        names=frozenset(ordered),
        assigned=assigned,
        statuses=tuple(name for name in STATUSES if name in ordered),
        executions=tuple(name for name in ordered if name.startswith("execution:")),
        unknown=tuple(name for name in ordered if name not in defined),
        legacy=tuple(name for name in ordered if defined.get(name, {}).get("legacy")),
    )


def _status_rule(f: _Facts) -> list[str]:
    if len(f.statuses) < 2:
        return []
    if len(f.statuses) == 2 and f.has(IN_PROGRESS) and f.has(TRIAGE):
        return [f"{TRIAGE} left beside the {IN_PROGRESS} claim: remove {TRIAGE}"]
    return [f"{len(f.statuses)} status labels ({', '.join(f.statuses)}): keep exactly one"]


def _execution_rule(f: _Facts) -> list[str]:
    if len(f.executions) > 1:
        return [
            f"several execution profiles ({', '.join(f.executions)}): keep one execution profile"
        ]
    if f.has(PLANNED) and not f.executions:
        return [f"{PLANNED} without an execution profile"]
    if f.has(DEFERRED) and f.executions:
        return [f"{DEFERRED} keeps {f.executions[0]}"]
    return []


def _rules(f: _Facts) -> list[str]:
    problems = [f"{name} is not defined in .github/labels.json" for name in f.unknown]
    problems += [f"legacy label {name}: re-evaluate and replace it" for name in f.legacy]
    problems += _status_rule(f)
    if f.has(P0) and f.has(P1):
        problems.append(f"both {P0} and {P1}")
    if f.has(P0) and not f.assigned:
        problems.append(f"{P0} unassigned")
    if f.has("risk:high") and f.has("risk:medium"):
        problems.append("both risk:high and risk:medium")
    problems += _execution_rule(f)
    if f.has(EXPERT) and not f.assigned:
        problems.append(f"{EXPERT} unassigned")
    problems += [f"{name} unassigned" for name in NEEDS_OWNER if f.has(name) and not f.assigned]
    if f.has(PLANNED):
        problems += [f"{PLANNED} with {name}" for name in NOT_PLANNABLE if f.has(name)]
    return problems


def issue_violations(
    labels: Iterable[str], assigned: bool, definitions: list[dict[str, Any]]
) -> list[str]:
    """The rules one issue breaks, in the order the JavaScript checker reports them."""
    return _rules(_facts(labels, assigned, definitions))


def is_untriaged(labels: Iterable[str]) -> bool:
    """True when triage still has to classify the issue."""
    names = set(labels)
    statuses = [name for name in STATUSES if name in names]
    return not statuses or statuses == [TRIAGE]


def priority_rank(labels: Iterable[str]) -> int:
    names = set(labels)
    return 0 if P0 in names else 1 if P1 in names else 2


@dataclass(frozen=True)
class Candidate:
    """What the dispatch rule reads of an issue."""

    number: int
    labels: tuple[str, ...]
    assigned: bool
    created_at: str
    #: The issue's parent, which names a ``breaking`` issue's unit through its next-major epic.
    parent: int | None = None


def load_windows(path: Path | None) -> dict[str, Any] | None:
    """The major windows file as written, or None when it is missing, unread or not an object:
    then every ``breaking`` issue is held, as the release check closes every window."""
    if path is None:
        return None
    try:
        windows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return windows if isinstance(windows, dict) else None


GAP_FLOOR_DAYS = 56
GAP_CEILING_DAYS = 3650
_DAY = re.compile(r"\d{4}-\d{2}-\d{2}")


def _positive(value: Any) -> int | None:
    """A positive integer as JSON gives one (``4321`` or ``4321.0``), never a boolean."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    return int(value) if value > 0 else None


def _real_day(text: Any) -> date | None:
    """A ``YYYY-MM-DD`` that names a real day; None for anything else, as the release check."""
    if not isinstance(text, str) or not _DAY.fullmatch(text):
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def breaking_hold(
    parent: int | None, windows: dict[str, Any] | None, source: str = WINDOWS_FILE
) -> str | None:
    """Why a ``breaking`` issue waits, or None once its unit's window is open.

    The unit is the one whose next-major epic (``units.<unit>.epic``) is the issue's parent. The
    window's own rules (its gap, its major) are the release check's, which keeps an invalid
    window off main; here an ``open`` that names that epic opens. ``source`` is the file the
    messages name.
    """
    if windows is None:
        return f"{BREAKING}: {source} cannot be read, so every breaking issue waits"
    units = windows.get("units")
    units = units if isinstance(units, dict) else {}
    found = [
        (unit, entry)
        for unit, entry in units.items()
        if isinstance(entry, dict)
        and _positive(entry.get("epic")) is not None
        and _positive(entry.get("epic")) == parent
    ]
    if not found:
        return (
            f"{BREAKING}: file it under its unit's next-major epic (units.<unit>.epic in {source})"
        )
    if len(found) > 1:
        names = " and ".join(unit for unit, _ in found)
        return f"{BREAKING}: #{parent} is the next-major epic of {names}; {source} must name one"
    unit, entry = found[0]
    window = entry.get("open")
    if (
        isinstance(window, dict)
        and _positive(window.get("epic")) == _positive(entry.get("epic"))
        and _positive(window.get("major")) is not None
    ):
        return None
    last = entry.get("lastMajor")
    released = _real_day(last.get("date")) if isinstance(last, dict) else None
    gap = _positive(windows.get("minimumGapDays"))
    days = gap if gap is not None and GAP_FLOOR_DAYS <= gap <= GAP_CEILING_DAYS else GAP_FLOOR_DAYS
    opens = (released + timedelta(days=days)).isoformat() if released else None
    when = f"it may open from {opens}" if opens else "opening it is the owner's decision"
    return f"{BREAKING}: {unit}'s major window is closed; {when}"


def held_reasons(
    issue: Candidate,
    definitions: list[dict[str, Any]],
    with_open_pr: frozenset[int] | set[int] = frozenset(),
    claimed: frozenset[int] | set[int] = frozenset(),
    windows: dict[str, Any] | None = None,
    windows_source: str = WINDOWS_FILE,
) -> list[str]:
    """Why a planned issue may not be dispatched; empty when a cell may take it.

    ``claimed`` adds issues a live claim comment holds, beside the ``status:in-progress`` label
    the JavaScript checker reads.
    """
    reasons = []
    if EXPERT in issue.labels:
        reasons.append(f"{EXPERT}: the owner's lane")
    elif issue.assigned:
        reasons.append("assigned: the owner's lane")
    if IN_PROGRESS in issue.labels or issue.number in claimed:
        reasons.append("claimed")
    if issue.number in with_open_pr:
        reasons.append("an open PR would close it")
    problems = issue_violations(issue.labels, issue.assigned, definitions)
    if problems:
        reasons.append(f"breaks a rule: {'; '.join(problems)}")
    if BREAKING in issue.labels:
        hold = breaking_hold(issue.parent, windows, windows_source)
        if hold:
            reasons.append(hold)
    return reasons


def dispatch_order(
    issues: Iterable[Candidate],
    definitions: list[dict[str, Any]],
    with_open_pr: frozenset[int] | set[int] = frozenset(),
    claimed: frozenset[int] | set[int] = frozenset(),
    windows: dict[str, Any] | None = None,
    windows_source: str = WINDOWS_FILE,
) -> tuple[list[Candidate], list[dict[str, Any]]]:
    """The issues a cell may take, in dispatch order, and why each other planned issue is held.

    Dispatch order is ``priority:0``, then ``priority:1``, then the rest, oldest first. Issues
    that are not planned are neither dispatchable nor held.
    """
    dispatchable: list[Candidate] = []
    held: list[dict[str, Any]] = []
    for issue in issues:
        if PLANNED not in issue.labels:
            continue
        reasons = held_reasons(issue, definitions, with_open_pr, claimed, windows, windows_source)
        if reasons:
            held.append({"number": issue.number, "reasons": reasons})
        else:
            dispatchable.append(issue)
    dispatchable.sort(key=lambda i: (priority_rank(i.labels), i.created_at, i.number))
    return dispatchable, held


def label_differences(
    definitions: list[dict[str, Any]], live: list[dict[str, Any]]
) -> dict[str, Any]:
    """Differences between the definitions and the repository's labels."""
    live_by_name = {label["name"]: label for label in live}
    names = {entry["name"] for entry in definitions}
    missing = [entry for entry in definitions if entry["name"] not in live_by_name]
    extra = [label["name"] for label in live if label["name"] not in names]
    changed = []
    for entry in definitions:
        label = live_by_name.get(entry["name"])
        if label is None:
            continue
        if str(label.get("color", "")).lower() != str(entry["color"]).lower():
            changed.append(
                f"{entry['name']}: color {entry['color']} in the file, "
                f"{label.get('color')} in GitHub"
            )
        if (label.get("description") or "") != entry["description"]:
            changed.append(
                f'{entry["name"]}: description differs from GitHub ("{label.get("description")}")'
            )
    return {"missing": missing, "extra": extra, "changed": changed}
