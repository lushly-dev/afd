"""The `reviews` source of `gate-outcome-collect`: the findings blocks of the pull requests
merged in the window, the proofs this machine ran, and the state of each issue a finding was
deferred to.

- Pull requests are listed through GitHub's REST API, closed ones by when they were last
  updated, newest first, until a page holds none updated in the window; each merged in the
  window has its body read for its Review section (block.py) and kept as a `review` line. A
  body with no Review section is `unreviewed`, counted in the coverage. The block is kept as
  first read after the merge: a later read that finds another block marks the line `edited`
  and keeps the first.
- The proof's own record on this machine (docs/operations/findings-proof.md: `proofs.jsonl`
  in `<state>/<owner>/<name>/`, `<state>` being BOTCORE_PROOF_STATE or botcore's state
  folder's `proofs`) is read whole, each run once into a `proof` line. Only a machine that ran a
  proof holds its line, so a proof a block claims and no machine's record holds is `claimed`.
- The issues deferred findings name are read through GraphQL, as the main source reads the
  issues fix commits close, and a newer `issue` line is written when one changed.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.disk.steps import doing
from botcore.commands.gate_outcome import github
from botcore.commands.gate_outcome import main as main_source
from botcore.commands.gate_outcome.block import read_body
from botcore.commands.gate_outcome.evidence import (
    ISSUE_RULES,
    PROOF_RULES,
    REVIEW_RULES,
    checked_evidence,
    resolve_command,
    resolve_covered_by,
    resolve_proof_check,
    resolve_proof_step,
    safe_name,
)
from botcore.commands.gate_outcome.github import GitHub, Stop
from botcore.commands.gate_outcome.record import Record, parse_time, repo_folder, stamp

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.checks import Known

PROOF_ENV = "BOTCORE_PROOF_STATE"
PROOF_FILE = "proofs.jsonl"
PROOF_VERSION = 1  # the proof record's version this botcore reads
PAGE = 100
BATCH = 40  # issues asked for in one GraphQL request
HEAD_OVERLAP = timedelta(minutes=1)  # buffer against clock skew in a resumed head sweep


def proof_dir() -> Path:
    """Where the proof keeps its record on this machine; BOTCORE_PROOF_STATE overrides it."""
    override = os.environ.get(PROOF_ENV)
    if override:
        return Path(override)
    home = Path.home()
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")
    else:
        base = Path(os.environ.get("XDG_STATE_HOME") or home / ".local" / "state")
    return base / "botcore" / "proofs"


@dataclass
class ReviewsRead:
    status: str  # read, partly or absent
    why: str | None = None
    found: int = 0  # pull requests merged in the window
    lines: list[dict] = field(default_factory=list)
    reviews_added: int = 0
    proofs: dict = field(default_factory=dict)
    issues: dict = field(default_factory=dict)
    edited: list[int] = field(default_factory=list)
    listed: bool = False  # every pull request merged in the window was read
    reached: dict | None = None  # how far a listing a limit stopped got
    continuation: dict | None = None  # local cursor to resume a stopped listing
    span_start: datetime | None = None
    span_end: datetime | None = None


def _harden_findings(
    findings: list[dict], known: Known | None, seen: dict[str, set[str]] | None
) -> list[dict]:
    """Resolve free-text finding fields (`added.command`, `covered_by`) against `known`,
    keeping a deterministic digest for anything unresolved."""
    hardened: list[dict] = []
    for finding in findings:
        one = dict(finding)
        added = one.get("added")
        if isinstance(added, dict) and isinstance(added.get("command"), str):
            one["added"] = {"command": resolve_command(added["command"], known, seen)}
        if isinstance(one.get("covered_by"), str):
            one["covered_by"] = resolve_covered_by(one["covered_by"], known, seen)
        hardened.append(one)
    return hardened


def review_line(
    pull: dict,
    at: str,
    held: dict | None,
    known: Known | None = None,
    seen: dict[str, set[str]] | None = None,
) -> dict | None:
    """The line to write for a merged pull request, or None when the record has it already."""
    number, merged = pull.get("number"), pull.get("merged_at")
    if type(number) is not int or parse_time(merged) is None:
        return None
    read = read_body(pull.get("body"))
    if held is not None:  # the same block, whether the record could hold it whole or not
        same = held["block"] == read.digest and (
            held["status"] == read.status or held["why"] == "too-large"
        )
        if same or held["edited"]:
            return None
        return {**held, "at": at, "edited": True}  # the first read stays; the edit is noted
    line = {
        "id": f"review:{number}", "kind": "review", "v": REVIEW_RULES, "at": at,
        "pr": number, "merged": merged, "first_read": at, "status": read.status,
        "why": read.why, "block": read.digest, "edited": False,
        "passes": [[p["pass"], p["tree"], safe_name(p["reviewer"]), safe_name(p["effort"])]
                   for p in read.passes],
        "findings": _harden_findings(read.findings, known, seen),
    }  # fmt: skip
    kept = checked_evidence(line)
    if kept is None and read.status == "reviewed":  # a block findings.mjs takes, too large here
        kept = checked_evidence({**line, "status": "unreadable", "why": "too-large",
                                 "block": read.digest, "passes": [], "findings": []})  # fmt: skip
    return kept


def _parse_continuation(
    raw: object, start: datetime, now: datetime
) -> tuple[str, datetime, datetime, int, datetime | None] | None:
    """Validate a saved listing continuation, returning `(phase, target_start, started, page,
    head_started)` or None when it cannot be used."""
    if not isinstance(raw, dict):
        return None
    phase, page = raw.get("phase"), raw.get("page")
    if phase not in ("tail", "head") or type(page) is not int or page < 1:
        return None
    cont_start = parse_time(raw.get("start"))
    started = parse_time(raw.get("started"))
    if (
        cont_start is None
        or started is None
        or started > now
        or start > started
        or start < cont_start
    ):
        return None
    head_started = parse_time(raw.get("head_started"))
    if phase == "head" and (head_started is None or head_started > now or head_started < started):
        return None
    return phase, cont_start, started, page, head_started


def _pulls(
    gh: GitHub,
    start: datetime,
    now: datetime,
    continuation: object = None,
) -> tuple[list[dict], bool, datetime, datetime]:
    """The pull requests merged from `start` to `now`, whether every page was read, and the
    covered span `[span_start, span_end]`. A limit reached part way raises Stop with what was
    listed so far in `stop.listed`, the resumable cursor in `stop.continuation` and progress in
    `stop.reached`.

    Resuming works in two phases over GitHub's `sort=updated&direction=desc` listing:
    1. `tail`: continue from the next unread page down to `oldest_updated < target_start`.
    2. `head`: once a resumed tail finishes, sweep from page 1 down to `started - 1 minute` so
       any pull request newly merged or updated (which moved it to the top of the list) during
       the multi-collection listing is guaranteed to be read.
    An uninterrupted single collection finishes in phase 1 with zero extra requests.
    """
    parsed = _parse_continuation(continuation, start, now)
    if parsed is None:
        phase, target_start, started, page, head_started = "tail", start, now, 1, None
        resumed = False
    else:
        phase, target_start, started, page, head_started = parsed
        resumed = True
    merged: list[dict] = []
    seen_prs: set[int] = set()
    pages_read = 0

    def take(listed: list) -> datetime | None:
        updated = []
        for pull in listed:
            if not isinstance(pull, dict):
                continue
            moment = parse_time(pull.get("merged_at"))
            number = pull.get("number")
            if (
                moment is not None
                and type(number) is int
                and target_start <= moment <= now
                and number not in seen_prs
            ):
                seen_prs.add(number)
                merged.append(pull)
            stamp_u = parse_time(pull.get("updated_at"))
            if stamp_u is not None:
                updated.append(stamp_u)
        return min(updated, default=None)

    def stop_with(stop: Stop, cur_phase: str, cur_page: int, cur_head: datetime | None) -> Stop:
        cursor: dict = {
            "phase": cur_phase,
            "start": stamp(target_start),
            "started": stamp(started),
            "page": cur_page,
        }
        if cur_phase == "head":
            cursor["head_started"] = stamp(cur_head or now)
        stop.listed = merged  # type: ignore[attr-defined]
        stop.continuation = cursor  # type: ignore[attr-defined]
        stop.reached = {  # type: ignore[attr-defined]
            "phase": cur_phase,
            "page": cur_page,
            "pages": pages_read,
            "pull_requests": len(merged),
        }
        return stop

    if phase == "tail":
        while True:
            try:
                listed = gh.get_list("pulls", state="closed", sort="updated", direction="desc",
                                     per_page=PAGE, page=page)  # fmt: skip
            except Stop as stop:
                raise stop_with(stop, "tail", page, None) from None
            pages_read += 1
            oldest = take(listed)
            if len(listed) < PAGE or oldest is None or oldest < target_start:
                break
            page += 1
        if not resumed:
            return merged, True, target_start, now
        phase, page, head_started = "head", 1, now
        head_was_resumed = False
    else:
        if page == 1:
            head_started = now
            head_was_resumed = False
        else:
            head_was_resumed = True

    while True:
        stop_before = started - HEAD_OVERLAP
        while True:
            try:
                listed = gh.get_list("pulls", state="closed", sort="updated", direction="desc",
                                     per_page=PAGE, page=page)  # fmt: skip
            except Stop as stop:
                raise stop_with(stop, "head", page, head_started) from None
            pages_read += 1
            oldest = take(listed)
            if len(listed) < PAGE or oldest is None or oldest < stop_before:
                break
            page += 1
        if not head_was_resumed:
            return merged, True, target_start, head_started or now
        # A resumed head sweep (page > 1) may have missed a PR updated while paused that jumped
        # to page 1. Sweep again from page 1 down to the previous head sweep's start.
        started = head_started or started
        head_started = now
        page = 1
        head_was_resumed = False


def _harden_proof_items(
    items: object, known: Known | None, seen: dict[str, set[str]] | None
) -> object:
    if not isinstance(items, list):
        return items
    hardened: list[object] = []
    for item in items:
        if (
            isinstance(item, dict)
            and item.get("kind") == "command"
            and isinstance(item.get("command"), str)
        ):
            hardened.append({**item, "command": resolve_command(item["command"], known, seen)})
        else:
            hardened.append(item)
    return hardened


def read_proofs(
    repo: str,
    record: Record,
    at: str,
    known: Known | None = None,
    seen: dict[str, set[str]] | None = None,
) -> tuple[list[dict], dict]:
    """This machine's proof runs not on record yet, and what was found."""
    folder = repo_folder(proof_dir(), repo)
    path = folder / PROOF_FILE
    doing("reading the proof record in", folder)
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return [], {"status": "absent", "found": 0, "added": 0,
                    "why": f"no proof has run on this machine ({path})"}  # fmt: skip
    lines: list[dict] = []
    found = unreadable = 0
    for text in data.decode("utf-8", errors="replace").splitlines():
        if not text.strip():
            continue
        try:
            raw = json.loads(text)
        except ValueError:
            unreadable += 1
            continue
        if not isinstance(raw, dict) or raw.get("type") != "proof" or raw.get("v") != PROOF_VERSION:
            unreadable += 1
            continue
        found += 1
        steps: list = raw["steps"] if isinstance(raw.get("steps"), list) else []
        raw_check = raw.get("check")
        kept_check = (
            resolve_proof_check(raw_check, known, seen) if isinstance(raw_check, str) else raw_check
        )
        kept_steps = [
            resolve_proof_step(step, known, seen) if isinstance(step, str) else step
            for step in steps
        ]
        line = checked_evidence({
            "id": f"proof:{raw.get('run')}", "kind": "proof", "v": PROOF_RULES, "at": at,
            "run": raw.get("run"), "started": raw.get("at"), "tree": raw.get("tree"),
            "commit": raw.get("commit"), "source": raw.get("source"),
            "check": kept_check, "steps": kept_steps,
            "items": _harden_proof_items(raw.get("items"), known, seen),
        })  # fmt: skip
        if line is None:
            unreadable += 1
        elif line["id"] not in record.proofs and all(line["id"] != held["id"] for held in lines):
            lines.append(line)
    entry: dict = {"status": "read", "found": found, "added": len(lines)}
    if unreadable:
        entry["unreadable"] = unreadable
    return lines, entry


def deferred_issues(record: Record, extra: list[dict]) -> list[int]:
    """Every issue a deferred finding on record names."""
    numbers = {
        finding["issue"]
        for line in [*record.reviews.values(), *extra]
        for finding in line["findings"]
        if finding.get("decision") == "deferred"
    }
    return sorted(numbers)


def read_issues(
    gh: GitHub, repo: str, record: Record, numbers: list[int], at: str
) -> tuple[list[dict], github.ServiceUnavailable | github.SourceUnreadable | Stop | None]:
    """Newer `issue` lines for the issues whose state or labels changed, as far as GitHub
    answers, and what stopped it, if anything did."""
    lines: list[dict] = []
    try:
        for start in range(0, len(numbers), BATCH):
            batch = numbers[start : start + BATCH]
            data = gh.graphql(main_source.query(repo, batch))
            held = data.get("repository")
            if not isinstance(held, dict):
                raise github.SourceUnreadable(f"GitHub gave no repository {repo} in its answer")
            for number in batch:
                node = held.get(f"n{number}")
                issue = main_source.issue_of(node) if isinstance(node, dict) else None
                if issue is None:
                    continue
                _, state, labels = issue
                kept = record.issues.get(f"issue:{number}")
                if kept and kept["state"] == state and kept["labels"] == labels:
                    continue
                line = checked_evidence({"id": f"issue:{number}", "kind": "issue",
                                         "v": ISSUE_RULES, "at": at, "number": number,
                                         "state": state, "labels": labels})  # fmt: skip
                if line is not None:
                    lines.append(line)
    except (Stop, github.ServiceUnavailable, github.SourceUnreadable) as exc:
        return lines, exc
    return lines, None


def read_reviews(  # noqa: PLR0913 - the source's inputs
    gh: GitHub, repo: str, record: Record, start: datetime, now: datetime, at: str,
    extra_issues: list[int] | None = None,
    *,
    known: Known | None = None,
    seen: dict[str, set[str]] | None = None,
    continuation: object = None,
) -> ReviewsRead:  # fmt: skip
    """The `reviews` source, start to end."""
    proofs, proof_entry = read_proofs(repo, record, at, known, seen)
    out = ReviewsRead("read", proofs=proof_entry, lines=list(proofs))
    stopped: Stop | None = None
    try:
        pulls, out.listed, out.span_start, out.span_end = _pulls(gh, start, now, continuation)
    except Stop as stop:  # what was listed is read; the next collection goes on
        pulls, stopped = getattr(stop, "listed", []), stop
    except github.ServiceUnavailable as exc:
        out.status, out.why = "absent", f"gh: GitHub could not be read ({exc})"
        return out
    except (github.SourceUnreadable, github.NotFound) as exc:
        out.status, out.why = "absent", f"github: GitHub's pull requests could not be read ({exc})"
        return out
    out.found = len(pulls)
    reviews = []
    for pull in sorted(pulls, key=lambda p: p["number"]):
        line = review_line(pull, at, record.reviews.get(f"review:{pull['number']}"), known, seen)
        if line is not None:
            reviews.append(line)
            if line["edited"]:
                out.edited.append(line["pr"])
    out.lines += reviews
    out.reviews_added = len(reviews)
    if stopped is not None:
        out.status, out.why = "partly", _stopped(stopped)
        out.reached = getattr(stopped, "reached", {"pages": 0, "pull_requests": len(pulls)})
        out.continuation = getattr(stopped, "continuation", None)
        return out
    numbers = sorted({*deferred_issues(record, reviews), *(extra_issues or [])})
    issues, failure = read_issues(gh, repo, record, numbers, at)
    out.lines += issues
    out.issues = {"found": len(numbers), "added": len(issues)}
    if failure is not None:
        out.status = "partly"
        out.why = (
            _stopped(failure)
            if isinstance(failure, Stop)
            else f"github: the issues deferred findings name could not all be read ({failure})"
        )
    return out


def _stopped(stop: Stop) -> str:
    return {
        "requests": "requests: reached the collection's limit of requests",
        "allowance": "allowance: the account's hourly GitHub allowance is down to half",
    }.get(stop.why, stop.why)
