"""Two-period comparison, work mix, and authoring-model attribution for `gate-outcome-report`.

When `compare_ending_days_ago` is passed, the report evaluates the current window and the comparison
window side by side, attaching:
- `compare`: the comparison window's report payload (`window`, `totals`, `rows`, `examples` when
  present, `not_observed` when present, `coverage`, `warnings`, `more`) plus `compare.mix`.
- `compare.mix`: `{"now": ..., "before": ...}`, each holding `changes`, `by_type` (Conventional
  Commit types plus `revert` and `other`), and `by_unit` from the default branch's first-parent
  history.
- `coverage.attributed_share` and `coverage.models` on both windows, joining merged changes with
  the skill-usage record so a change attributes to a model only when tied to exactly one
  non-reviewer, non-repair-only authoring session (`mixed` or `unknown` otherwise).
- `coverage.without_number` on both windows: the changes whose subject has no pull request number
  and whose commit names no `Factory-session:`, and how many of them GitHub's answer (or the ones
  kept from before) gave one (change_numbers.py).
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.gate_outcome.change_numbers import find_numbers
from botcore.commands.gate_outcome.checks import default_ref
from botcore.commands.gate_outcome.collect import share
from botcore.commands.gate_outcome.main import GIT_SECONDS, units_at
from botcore.commands.gate_outcome.record import parse_time
from botcore.commands.gate_outcome.report_checks import (
    _ENVELOPE_RESERVE,
    MAX_RESPONSE_CHARS,
    _indented_item_chars,
)
from botcore.commands.gate_outcome.units import REPOSITORY, Units
from botcore.commands.skill_usage.events import DELEGATE, EDIT, SUBAGENT
from botcore.commands.skill_usage.store import (
    Local,
    RecordDamaged,
)
from botcore.commands.skill_usage.store import Record as SkillRecord
from botcore.commands.skill_usage.store import (
    load_record as load_skill_record,
)
from botcore.commands.skill_usage.store import (
    state_dir as skill_state_dir,
)
from botcore.commands.skill_usage.triggers import SESSION_TRAILER, session_tag

_RECORD, _FIELD = "\x1e", "\x1f"
_NUMBER = r"\d{1,9}"
_PULL_REQUEST = re.compile(rf"\(#({_NUMBER})\)\s*$|^Merge pull request #({_NUMBER})\b", re.ASCII)
_CONVENTIONAL = re.compile(r"^([a-z][a-z0-9_-]*)(?:\([^)\n]*\))?!?:", re.IGNORECASE)
_REVIEW_SKILL = "review-code"
_COMPARE_OMIT_KEYS = frozenset({"repository", "machines"})


@dataclass
class MergedChange:
    """One change merged to the default branch."""

    sha: str
    at: datetime
    pr: int | None
    commit_type: str
    files: list[str]
    sessions: tuple[str, ...] = ()


def commit_type_of(subject: str) -> str:
    """Conventional Commit type (`feat`, `fix`, `docs`, ...), `revert`, or `other`."""
    cleaned = subject.strip()
    if cleaned.startswith('Revert "'):
        return "revert"
    match = _CONVENTIONAL.match(cleaned)
    if match:
        return match.group(1).lower()
    return "other"


def _pr_number(subject: str) -> int | None:
    match = _PULL_REQUEST.search(subject.strip())
    return int(match.group(1) or match.group(2)) if match else None


def read_merged_changes(
    root: Path, since: datetime, until: datetime
) -> tuple[list[MergedChange], Counter[int], str | None, str | None]:
    """Read first-parent commits on the default branch within `[since, until)`, plus how
    many commits on the branch carry each PR number (one that several carry is never trusted for
    PR-number linking), the tip commit SHA, and an error message if git could not read the default
    branch."""
    found = default_ref(root)
    if found is None:
        return (
            [],
            Counter(),
            None,
            "the checkout has no default branch (origin's HEAD, origin/main or main)",
        )
    _ref, tip_commit = found
    margin = since - timedelta(days=1)
    try:
        text = git_out(
            root,
            "-c",
            "core.quotePath=false",
            "log",
            tip_commit,
            "--first-parent",
            "-m",
            "--root",
            "--no-renames",
            "-z",
            "--name-only",
            f"--since={margin.isoformat()}",
            f"--format={_RECORD}%H{_FIELD}%cI{_FIELD}"
            f"%(trailers:key={SESSION_TRAILER},valueonly,separator=%x1d){_FIELD}%s",
            timeout=GIT_SECONDS,
        )
        subjects = git_out(
            root,
            "-c",
            "core.quotePath=false",
            "log",
            tip_commit,
            "--first-parent",
            "--format=%s",
            timeout=GIT_SECONDS,
        )
    except GitError as exc:
        return [], Counter(), tip_commit, f"default branch history could not be read: {exc}"

    changes: list[MergedChange] = []
    for entry in text.split(_RECORD)[1:]:
        head, _, rest = entry.partition("\0")
        fields = head.split(_FIELD, 3)
        if len(fields) != 4:  # noqa: PLR2004
            continue
        sha, stamped, trailers, subject = fields
        moment = parse_time(stamped.strip())
        if moment is None or not since <= moment < until:
            continue
        files = [name.strip("\n") for name in rest.split("\0") if name.strip("\n")]
        tags = tuple(tag.strip() for tag in trailers.split("\x1d") if tag.strip())
        changes.append(
            MergedChange(
                sha=sha.strip(),
                at=moment,
                pr=_pr_number(subject),
                commit_type=commit_type_of(subject),
                files=files,
                sessions=tags,
            )
        )

    numbers = (_pr_number(line) for line in subjects.splitlines())
    return changes, Counter(n for n in numbers if n is not None), tip_commit, None


def work_mix(changes: list[MergedChange], units: Units) -> dict:
    """Count merged changes by Conventional Commit type and by repository unit."""
    by_type: Counter[str] = Counter()
    by_unit: Counter[str] = Counter()
    for change in changes:
        by_type[change.commit_type] += 1
        found_units, _ = units.units_for(change.files) if units.folders else ([], False)
        for unit in found_units or [REPOSITORY]:
            by_unit[unit] += 1
    return {
        "changes": len(changes),
        "by_type": dict(sorted(by_type.items(), key=lambda kv: (-kv[1], kv[0]))),
        "by_unit": dict(sorted(by_unit.items(), key=lambda kv: (-kv[1], kv[0]))),
    }


def _entry_models(entry: dict) -> set[str]:
    found: set[str] = set()
    raw_models = entry.get("models")
    if isinstance(raw_models, list):
        found.update(item.strip() for item in raw_models if isinstance(item, str) and item.strip())
    model = entry.get("model")
    if isinstance(model, str) and model.strip():
        found.add(model.strip())
    return found


def _attribution_index(
    repo: str, skill_record: SkillRecord
) -> tuple[
    dict[int, list[str]],
    dict[str, str],
    dict[str, set[str]],
    dict[str, list[str]],
    set[str],
]:
    """Pre-index skill-usage sessions and events for single-session authoring attribution."""
    loaded_review: set[str] = set()
    models_by_session: dict[str, set[str]] = {}
    for event in skill_record.events:
        if event.agent == SUBAGENT:
            continue
        if event.skill == _REVIEW_SKILL and event.path != EDIT:
            loaded_review.add(event.thread)
        if isinstance(event.model, str) and event.model.strip():
            models_by_session.setdefault(event.thread, set()).add(event.model.strip())

    non_authors: set[str] = set()
    for sid, entry in skill_record.sessions.items():
        if entry.get("agent") == DELEGATE and sid in loaded_review:
            non_authors.add(sid)
        entry_models = _entry_models(entry)
        if entry_models:
            models_by_session.setdefault(sid, set()).update(entry_models)

    opened_by_pr: dict[int, list[str]] = {}
    authoring_delegates: dict[str, list[str]] = {}
    tag_to_session: dict[str, str] = {}
    for sid, entry in sorted(skill_record.sessions.items()):
        tag_to_session[session_tag(sid)] = sid
        if entry.get("agent") == DELEGATE and sid not in non_authors:
            parent = entry.get("parent")
            if isinstance(parent, str) and parent and parent != sid:
                authoring_delegates.setdefault(parent, []).append(sid)
        if sid in non_authors:
            continue
        refs = entry.get("pull_requests")
        for item in refs if isinstance(refs, list) else []:
            if not isinstance(item, dict) or item.get("opened") is not True:
                continue
            ref = item.get("ref")
            if not isinstance(ref, str):
                continue
            repository, _, number = ref.rpartition("#")
            if repository.casefold() != repo.casefold():
                continue
            if not re.fullmatch(_NUMBER, number, re.ASCII):
                continue
            pr_num = int(number)
            bucket = opened_by_pr.setdefault(pr_num, [])
            if sid not in bucket:
                bucket.append(sid)

    return opened_by_pr, tag_to_session, models_by_session, authoring_delegates, non_authors


def _session_models(
    session_id: str,
    models_by_session: dict[str, set[str]],
    authoring_delegates: dict[str, list[str]],
) -> tuple[set[str], bool]:
    """Every model recorded on `session_id` and its non-reviewer authoring delegates, plus whether
    any authoring participant had no recorded model (so single-model attribution cannot hold)."""
    models: set[str] = set()
    any_unknown = False
    visited: set[str] = set()
    stack = [session_id]
    while stack:
        current = stack.pop()
        if current in visited:
            continue
        visited.add(current)
        current_models = models_by_session.get(current, set())
        if not current_models:
            any_unknown = True
        else:
            models.update(current_models)
        for child in authoring_delegates.get(current, ()):
            if child not in visited:
                stack.append(child)
    return models, any_unknown


def _classify_session(
    session_id: str,
    models_by_session: dict[str, set[str]],
    authoring_delegates: dict[str, list[str]],
) -> str:
    models, any_unknown = _session_models(session_id, models_by_session, authoring_delegates)
    if len(models) > 1:
        return "mixed"
    if any_unknown or not models:
        return "unknown"
    return next(iter(models))


def attribute_changes(
    changes: list[MergedChange],
    shared: set[int],
    repo: str,
    skill_record: SkillRecord,
) -> dict:
    """Attribute each merged change to one authoring model, `mixed`, or `unknown`."""
    (
        opened_by_pr,
        tag_to_session,
        models_by_session,
        authoring_delegates,
        non_authors,
    ) = _attribution_index(repo, skill_record)

    counts: Counter[str] = Counter()
    for change in changes:
        if change.sessions:
            unique_tags = list(dict.fromkeys(change.sessions))
            resolved: list[str] = []
            unresolved = 0
            for tag in unique_tags:
                sid = tag_to_session.get(tag)
                if sid is None:
                    unresolved += 1
                elif sid not in non_authors and sid not in resolved:
                    resolved.append(sid)
            author_slots = len(resolved) + unresolved
            if author_slots > 1:
                counts["mixed"] += 1
            elif len(resolved) == 1:
                counts[_classify_session(resolved[0], models_by_session, authoring_delegates)] += 1
            else:
                counts["unknown"] += 1
            continue

        if change.pr is None or change.pr in shared:
            counts["unknown"] += 1
            continue
        authors = opened_by_pr.get(change.pr, [])
        if len(authors) == 0:
            counts["unknown"] += 1
        elif len(authors) > 1:
            counts["mixed"] += 1
        else:
            counts[_classify_session(authors[0], models_by_session, authoring_delegates)] += 1

    total = len(changes)
    attributed = sum(n for name, n in counts.items() if name not in ("mixed", "unknown"))
    models = [
        {"model": name, "role": "author", "changes": n}
        for name, n in sorted(
            ((k, v) for k, v in counts.items() if k not in ("mixed", "unknown")),
            key=lambda kv: (-kv[1], kv[0]),
        )
    ]
    if counts["mixed"]:
        models.append({"model": "mixed", "role": "author", "changes": counts["mixed"]})
    if counts["unknown"]:
        models.append({"model": "unknown", "role": "author", "changes": counts["unknown"]})
    return {
        "attributed_share": share(attributed, total) if total else None,
        "models": models,
    }


def _load_skills_safely(here: Local, warnings: list[str]) -> SkillRecord:
    try:
        skill_record = load_skill_record(skill_state_dir(), here)
    except (RecordDamaged, OSError) as exc:
        warnings.append(
            f"The skill-usage record could not be read ({exc}); authoring-model attribution is "
            "marked unknown"
        )
        return SkillRecord()
    if skill_record.missing:
        warnings.append(
            f"Skill-usage shared folder was not read ({skill_record.missing}); authoring-model "
            "attribution reflects this machine only"
        )
    if skill_record.partial:
        warnings.append(
            f"Skill-usage copies for {', '.join(skill_record.partial)} are not whole; "
            "authoring-model attribution may be incomplete"
        )
    if skill_record.damaged:
        warnings.append(
            f"{skill_record.damaged} lines of the skill-usage record could not be read; "
            "authoring-model attribution may be incomplete"
        )
    return skill_record


def _response_chars(data: dict) -> int:
    return len(json.dumps({"success": True, "data": data}, indent=2)) + _ENVELOPE_RESERVE


def _pop_item(section: dict, key: str, depth: int) -> int:
    """Pop one item from `section[key]`, increment `section['more'][key]`, and return the
    approximate indented characters freed."""
    items = section.get(key)
    if not isinstance(items, list) or not items:
        return 0
    item = items.pop()
    more = section.setdefault("more", {})
    more[key] = int(more.get(key, 0)) + 1
    item_chars = _indented_item_chars(item, depth=depth)
    if items:
        return item_chars + 2  # comma + newline
    return item_chars + (depth - 1) * 2 + 2  # collapses back to `[]`


def _trim_list_to(section: dict, key: str, depth: int, keep_min: int, over: int) -> int:
    items = section.get(key)
    if not isinstance(items, list):
        return over
    while over > 0 and len(items) > keep_min:
        freed = _pop_item(section, key, depth)
        if freed <= 0:
            break
        over -= freed
    return over


_NESTED_COMPARE_TARGETS = (
    (
        "when_it_runs",
        ("ungrouped", "multiple_groups", "slow_new_tests", "new_files_without_timing"),
    ),
    ("per_merge_budget", ("top_adders",)),
)


def _trim_nested_sections(compare: dict, data: dict, over: int) -> int:
    for sec_key, sub_keys in _NESTED_COMPARE_TARGETS:
        for parent, depth in ((compare, 5), (data, 4)):
            sub = parent.get(sec_key)
            if isinstance(sub, dict):
                for sub_key in sub_keys:
                    over = _trim_list_to(sub, sub_key, depth, 0, over)
    return over


def _trim_nested_exact(compare: dict, data: dict) -> bool:
    for sec_key, sub_keys in _NESTED_COMPARE_TARGETS:
        for parent, depth in ((compare, 5), (data, 4)):
            sub = parent.get(sec_key)
            if not isinstance(sub, dict):
                continue
            for sub_key in sub_keys:
                if _response_chars(data) <= MAX_RESPONSE_CHARS:
                    return True
                while (
                    _response_chars(data) > MAX_RESPONSE_CHARS and len(sub.get(sub_key) or []) > 0
                ):
                    _pop_item(sub, sub_key, depth)
    return _response_chars(data) <= MAX_RESPONSE_CHARS


def fit_compare_response_budget(data: dict) -> None:
    """Keep the combined primary + compare indented JSON strictly under `MAX_RESPONSE_CHARS`
    without re-serializing on every popped item and without dropping warnings."""
    over = _response_chars(data) - MAX_RESPONSE_CHARS
    if over <= 0:
        return
    compare = data.get("compare")
    if not isinstance(compare, dict):
        return

    # 1. Trim `not_observed` lists down to 0 (compare first, then primary).
    for section, depth in ((compare, 4), (data, 3)):
        over = _trim_list_to(section, "not_observed", depth, 0, over)

    # 1b. Trim nested when_it_runs / per_merge_budget lists, costly_and_quiet, and edit-only lists.
    over = _trim_nested_sections(compare, data, over)

    for key in ("costly_and_quiet", "only_fails_when_edited"):
        for section, depth in ((compare, 4), (data, 3)):
            over = _trim_list_to(section, key, depth, 0, over)

    # 2. Trim `examples` lists, keeping at least 1 if present.
    for section, depth in ((compare, 4), (data, 3)):
        over = _trim_list_to(section, "examples", depth, 1, over)

    # 3. Alternate trimming `rows` from whichever period has more rows, keeping at least 1 each.
    while over > 0:
        now_len = len(data.get("rows") or [])
        before_len = len(compare.get("rows") or [])
        if now_len <= 1 and before_len <= 1:
            break
        if before_len >= now_len:
            over -= _pop_item(compare, "rows", 4)
        else:
            over -= _pop_item(data, "rows", 3)

    # Re-measure once accurately; if still slightly over due to `more` counter digit growth,
    # finish trimming compare rows (even down to 0) before leaving warnings untouched.
    if _response_chars(data) <= MAX_RESPONSE_CHARS:
        return
    if _trim_nested_exact(compare, data):
        return
    for section, key, depth, keep_min in (
        (compare, "not_observed", 4, 0),
        (data, "not_observed", 3, 0),
        (compare, "costly_and_quiet", 4, 0),
        (data, "costly_and_quiet", 3, 0),
        (compare, "only_fails_when_edited", 4, 0),
        (data, "only_fails_when_edited", 3, 0),
        (compare, "examples", 4, 0),
        (data, "examples", 3, 1),
        (compare, "rows", 4, 0),
        (data, "rows", 3, 1),
    ):
        if _response_chars(data) <= MAX_RESPONSE_CHARS:
            return
        while _response_chars(data) > MAX_RESPONSE_CHARS and len(section.get(key) or []) > keep_min:
            _pop_item(section, key, depth)


def _append_warnings(data: dict, extra: list[str], warnings_limit: int | None) -> None:
    if not extra:
        return
    warnings = data.setdefault("warnings", [])
    if warnings_limit is None:
        warnings.extend(extra)
        return
    room = max(0, warnings_limit - len(warnings))
    warnings.extend(extra[:room])
    overflow = len(extra) - room
    if overflow > 0:
        more = data.setdefault("more", {})
        more["warnings"] = int(more.get("warnings", 0)) + overflow


def attach_compare(  # noqa: PLR0913 - primary and comparison windows plus repo context
    data: dict,
    before_data: dict,
    window,  # noqa: ANN001 - Window
    before_window,  # noqa: ANN001 - Window
    root: Path,
    repo: str,
    here: Local,
    *,
    warnings_limit: int | None = None,
    decision_compare: bool = False,
) -> None:
    """Attach `compare` (including `mix`), plus `attributed_share` and `models` on both windows."""
    since = min(window.since, before_window.since)
    until = max(window.until, before_window.until)
    all_changes, carried, tip_commit, git_error = read_merged_changes(root, since, until)
    now_changes = [c for c in all_changes if window.since <= c.at < window.until]
    before_changes = [c for c in all_changes if before_window.since <= c.at < before_window.until]

    # A window's own changes only: the days between two windows are in neither. Trailers settle
    # a fleet cell's change without its number
    without = [c for c in (*now_changes, *before_changes) if c.pr is None and not c.sessions]
    looked = find_numbers(repo, (c.sha for c in without), carried)
    for change in without:
        change.pr = looked.numbers.get(change.sha)
    shared = {number for number, count in carried.items() if count > 1} | looked.shared

    units = units_at(root, tip_commit) if tip_commit else Units(source="none")
    mix = {
        "now": work_mix(now_changes, units),
        "before": work_mix(before_changes, units),
    }

    extra_warnings: list[str] = []
    if window.since < before_window.until and before_window.since < window.until:
        extra_warnings.append(
            f"Comparison windows overlap ({window.first} to {window.last} and "
            f"{before_window.first} to {before_window.last}); the same changes, runs and "
            "findings count in both"
        )
    if decision_compare:
        extra_warnings.append(
            "by: decision rows reflect standing decision files at the default branch tip as of "
            "today in both windows, not historical snapshots of the comparison window"
        )
    if git_error:
        extra_warnings.append(
            f"Work mix and model attribution could not read default branch history: {git_error}"
        )
    extra_warnings.extend(looked.warnings())
    skill_record = _load_skills_safely(here, extra_warnings)

    now_attr = attribute_changes(now_changes, shared, repo, skill_record)
    before_attr = attribute_changes(before_changes, shared, repo, skill_record)
    data["coverage"]["attributed_share"] = now_attr["attributed_share"]
    data["coverage"]["models"] = now_attr["models"]
    before_data["coverage"]["attributed_share"] = before_attr["attributed_share"]
    before_data["coverage"]["models"] = before_attr["models"]
    data["coverage"]["without_number"] = looked.counts(c.sha for c in now_changes)
    before_data["coverage"]["without_number"] = looked.counts(c.sha for c in before_changes)

    compare_payload = {k: v for k, v in before_data.items() if k not in _COMPARE_OMIT_KEYS}
    compare_payload["mix"] = mix
    data["compare"] = compare_payload
    _append_warnings(data, extra_warnings, warnings_limit)
    fit_compare_response_budget(data)
