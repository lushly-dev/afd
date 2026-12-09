"""Triage label rules, ported from AFD's ``scripts/issue-labels.mjs``.

The two implementations share their rules and their messages word for word;
``tests/test_labels.py`` carries the JavaScript tests' cases so they keep agreeing. The rules
read the label definitions the repository adapter names (AFD's ``.github/labels.json``) and,
when it names one, the trusted-author list (AFD's ``scripts/policy/trusted-authors.json``): an
issue from an account not on it may not be planned or in progress without ``intake:accepted``,
which only the owner adds (#4149). An author is a kind and a login, so a user and an App of the
same name differ; an author that cannot be read, like a list that cannot be read, is outside.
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
#: Owner-parked: no work, no questions until the owner unparks it; only the owner sets it.
PARKED = "status:parked"
STATUSES = (TRIAGE, PLANNED, IN_PROGRESS, DEFERRED, PARKED)
P0 = "priority:0"
P1 = "priority:1"
EXPERT = "execution:expert-escalation"
NEEDS_DECISION = "needs:decision"
NEEDS_OWNER = (NEEDS_DECISION, "needs:operator")
NOT_PLANNABLE = (NEEDS_DECISION, "needs:operator", "blocked")
ACCEPTED = "intake:accepted"
BREAKING = "breaking"
WINDOWS_FILE = "scripts/release/major-windows.json"

#: Every label a rule names; the tests keep each one defined and current in the file.
RULE_LABELS = (
    *STATUSES,
    P0,
    P1,
    "risk:high",
    "risk:medium",
    EXPERT,
    *NOT_PLANNABLE,
    ACCEPTED,
    BREAKING,
)

_COLOR = re.compile(r"[0-9a-fA-F]{6}")
# GitHub logins and App slugs: letters, digits and hyphens, never a leading hyphen. A user's
# login cannot hold ``/`` or ``[``, so ``app/<slug>`` and ``<slug>[bot]`` can only name an App.
_LOGIN = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,99}")
_KINDS = ("user", "app")
_TRUSTED_KEYS = ("schemaVersion", "issues")
# Keys the list shares with ci-ok's author rule (scripts/check-pr-author.mjs, #4150), which
# judges pullRequests; this reader only checks that each of its entries is a flat object.
_SHARED_KEYS = ("$comment", "pullRequests")
_ENTRY_KEYS = ("kind", "login")


@dataclass(frozen=True)
class Identity:
    """An issue's author: ``user`` or ``app``, and the login or slug as GitHub reports it."""

    kind: str
    login: str

    @property
    def key(self) -> str:
        return f"{self.kind}:{self.login.lower()}"


def _login_identity(login: object) -> Identity | None:
    if not isinstance(login, str):
        return None
    if login.startswith("app/"):
        kind, name = "app", login[4:]
    elif login.endswith("[bot]"):
        kind, name = "app", login[:-5]
    else:
        kind, name = "user", login
    return Identity(kind, name) if _LOGIN.fullmatch(name) else None


def author_identity(raw: object) -> Identity | None:
    """An author from a login string or an author object, or None when it cannot be read.

    ``gh --json author`` spells an App ``app/<slug>`` with ``is_bot: true``; GitHub's REST API
    (the factory gateway's) spells it ``<slug>[bot]``, with ``type: "Bot"`` on a user object. A
    flag that disagrees with the spelling, or is not a boolean or a known type, reads as None.
    """
    if isinstance(raw, str):
        return _login_identity(raw)
    if not isinstance(raw, dict):
        return None
    identity = _login_identity(raw.get("login"))
    if identity is None:
        return None
    app = identity.kind == "app"
    if "is_bot" in raw and raw["is_bot"] is not app:
        return None
    if "type" in raw and raw["type"] != ("Bot" if app else "User"):
        return None
    return identity


@dataclass(frozen=True)
class Trust:
    """The trusted authors of issues. ``problem`` says why a list that could not be used trusts
    no one."""

    keys: frozenset[str]
    problem: str | None = None

    def trusts(self, author: Identity | None) -> bool:
        """True only for an author that was read and is on the list."""
        return author is not None and author.key in self.keys


@dataclass(frozen=True)
class Acceptance:
    """When ``intake:accepted`` was last added, and when the title or body was last edited, as
    the factory gateway's one-issue read reports them (ISO 8601, UTC). None for a time it could
    not give: an acceptance that cannot be dated does not count."""

    at: str | None
    edited_at: str | None

    @property
    def stands(self) -> bool:
        """True when the acceptance is dated and nothing was edited after it. GitHub dates both
        to the second, so an edit in the label's own second voids it too."""
        return self.at is not None and (self.edited_at is None or self.edited_at < self.at)


def acceptance_from(raw: object) -> Acceptance:
    """The gateway's ``accepted`` object, ``{at, editedAt}``; anything else cannot be dated."""
    fields = raw if isinstance(raw, dict) else {}
    at, edited = fields.get("at"), fields.get("editedAt")
    return Acceptance(
        at if isinstance(at, str) and at else None,
        edited if isinstance(edited, str) and edited else None,
    )


# The list may hold no backslash, so no string in it can hide a quote and every key in it is
# a literal ``"name":``. Counting those finds a key given twice, which a JSON parser would
# silently resolve to its last value.
_KEY = re.compile(r'"([^"]*)"\s*:')


def _scalar(value: object) -> bool:
    """A JSON string, number, boolean or null: a value that holds no key."""
    return value is None or isinstance(value, (str, int, float, bool))


def parse_trusted_authors(text: str) -> Trust:
    """Parse and validate the list: ``{"schemaVersion": 1, "issues": [{"kind", "login"}]}``,
    beside which only a ``$comment`` string and ci-ok's ``pullRequests`` list of flat objects
    may stand. Raises ValueError on anything else."""
    if "\\" in text:
        raise ValueError("the list holds a backslash")
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("the list must be an object")
    extra = [key for key in data if key not in _TRUSTED_KEYS + _SHARED_KEYS]
    if extra:
        raise ValueError(f"unknown key {extra[0]}")
    if "$comment" in data and not isinstance(data["$comment"], str):
        raise ValueError("$comment must be a string")
    shared = data.get("pullRequests", [])
    if not isinstance(shared, list) or not all(
        isinstance(entry, dict) and all(_scalar(value) for value in entry.values())
        for entry in shared
    ):
        raise ValueError("pullRequests must be a list of flat objects")
    version = data.get("schemaVersion")
    if isinstance(version, bool) or version != 1:
        raise ValueError("schemaVersion must be 1")
    if not isinstance(data.get("issues"), list):
        raise ValueError("issues must be a list")
    keys: set[str] = set()
    for entry in data["issues"]:
        if not isinstance(entry, dict):
            raise ValueError("an issues entry is not an object")
        unknown = [key for key in entry if key not in _ENTRY_KEYS]
        if unknown:
            raise ValueError(f"unknown key {unknown[0]} in an issues entry")
        if entry.get("kind") not in _KINDS:
            raise ValueError("an issues entry has no kind user or app")
        login = entry.get("login")
        if not isinstance(login, str) or not _LOGIN.fullmatch(login):
            raise ValueError("an issues entry has no valid login")
        key = Identity(entry["kind"], login).key
        if key in keys:
            raise ValueError(f"{entry['kind']} {login} is listed twice")
        keys.add(key)
    named = len(data) + len(_ENTRY_KEYS) * len(data["issues"]) + sum(len(e) for e in shared)
    if len(_KEY.findall(text)) != named:
        raise ValueError("a key is given twice")
    return Trust(frozenset(keys))


def load_trusted_authors(path: Path) -> Trust:
    """The list at ``path``. Never raises: a list that is missing, unreadable or misshapen
    trusts no one, and ``problem`` says why."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, ValueError) as exc:
        reason = exc.strerror if isinstance(exc, OSError) and exc.strerror else str(exc)
        return Trust(frozenset(), f"cannot use the trusted-author list: {reason}")
    return trust_from_text(text)


def trust_from_text(text: str) -> Trust:
    """The list in ``text``, as the gateway reads it from main. Never raises: a misshapen list
    trusts no one, and ``problem`` says why."""
    try:
        return parse_trusted_authors(text)
    except RecursionError:
        return Trust(frozenset(), "cannot use the trusted-author list: it is nested too deeply")
    except ValueError as exc:
        return Trust(frozenset(), f"cannot use the trusted-author list: {exc}")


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
    author: Identity | None
    acceptance: Acceptance | None
    trust: Trust | None
    statuses: tuple[str, ...]
    executions: tuple[str, ...]
    unknown: tuple[str, ...]
    legacy: tuple[str, ...]

    def has(self, name: str) -> bool:
        return name in self.names


def _facts(
    labels: Iterable[str],
    assigned: bool,
    definitions: list[dict[str, Any]],
    author: Identity | None,
    acceptance: Acceptance | None,
    trust: Trust | None,
) -> _Facts:
    ordered = list(dict.fromkeys(labels))  # Insertion order, as a JavaScript Set keeps it.
    defined = {entry["name"]: entry for entry in definitions}
    return _Facts(
        names=frozenset(ordered),
        assigned=assigned,
        author=author,
        acceptance=acceptance,
        trust=trust,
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


def outside_reason(
    labels: Iterable[str],
    *,
    author: Identity | None,
    acceptance: Acceptance | None,
    trust: Trust | None,
) -> str | None:
    """Why an issue, whatever its status, is outside work the owner has not accepted, or None.

    ``acceptance`` is None for a read that does not date the label (``gh`` and the issue lists):
    the label alone then counts. The gateway's one-issue read, which ``cell-register`` and
    ``lane-enqueue`` use, dates it, and an edit to the title or body after it voids it.
    """
    if trust is None or trust.trusts(author):  # No list means no author rule.
        return None
    who = (
        f"outside account {author.kind} {author.login}"
        if author is not None
        else "an author that cannot be read"
    )
    if ACCEPTED not in set(labels):
        return f"from {who} without {ACCEPTED}, which only the owner adds"
    if acceptance is not None and not acceptance.stands:
        return (
            f"from {who}, edited after {ACCEPTED} or with an acceptance that cannot be dated: "
            "the owner adds it again after reading the edit"
        )
    return None


def _author_rule(f: _Facts) -> list[str]:
    status = next((name for name in (PLANNED, IN_PROGRESS) if f.has(name)), None)
    if status is None:
        return []
    reason = outside_reason(f.names, author=f.author, acceptance=f.acceptance, trust=f.trust)
    return [] if reason is None else [f"{status} {reason}"]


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
    problems += _author_rule(f)
    return problems


def issue_violations(
    labels: Iterable[str],
    assigned: bool,
    definitions: list[dict[str, Any]],
    *,
    author: Identity | None,
    trust: Trust | None,
    acceptance: Acceptance | None = None,
) -> list[str]:
    """The rules one issue breaks, in the order the JavaScript checker reports them.

    ``trust`` is None only for a repository whose adapter names no trusted-author list, which
    has no author rule; with a list, an ``author`` that is None is outside. ``acceptance``,
    which only the gateway's one-issue read gives, adds the one rule the JavaScript checker
    cannot judge: an acceptance older than the issue's last edit does not count.
    """
    return _rules(_facts(labels, assigned, definitions, author, acceptance, trust))


def is_untriaged(labels: Iterable[str]) -> bool:
    """True when triage still has to classify the issue."""
    names = set(labels)
    statuses = [name for name in STATUSES if name in names]
    return not statuses or statuses == [TRIAGE]


def is_accepted_deferral(labels: Iterable[str]) -> bool:
    """True for a deferred issue the owner has since accepted: triage classifies it again."""
    names = set(labels)
    return DEFERRED in names and ACCEPTED in names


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
    author: Identity | None = None
    acceptance: Acceptance | None = None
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
    *,
    trust: Trust | None,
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
    problems = issue_violations(
        issue.labels,
        issue.assigned,
        definitions,
        author=issue.author,
        trust=trust,
        acceptance=issue.acceptance,
    )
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
    *,
    trust: Trust | None,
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
        reasons = held_reasons(
            issue, definitions, with_open_pr, claimed, windows, windows_source, trust=trust
        )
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
