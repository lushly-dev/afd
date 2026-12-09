"""The `reviews` source of `gate-outcome-collect`: the findings blocks of the pull requests
merged in the window, the proofs this machine ran, and the state of each issue a finding was
deferred to.

- Pull requests are listed through GitHub's REST API, closed ones by when they were last
  updated, newest first, until a page holds none updated in the window; each merged in the
  window has its body read for its Review section (block.py) and kept as a `review` line. A
  body with no Review section is `unreviewed`, counted in the coverage. The block is kept as
  first read after the merge: a later read that finds another block marks the line `edited`
  and keeps the first, except that a collector with a newer `REVIEW_RULES` re-reads an older
  `unreadable` line whose reason it may resolve (`REREAD_WHY`), revisiting pull requests past
  the listing window so a resolved read wins. A block whose header has `parts` is joined to the
  parts its author posted as comments, read through REST a page of 100 at a time, and only for
  such a body the record does not hold yet: no GraphQL query reads bodies, so none changes cost
  (lushly-dev/afd#4497). Every other pull request listed is read first, and those comments
  after, each whole within one collection: a fresh body (the listing's, or its own answer's),
  then every page from the first. No cost is estimated ahead: the read is tried, and one a limit
  or an error stops records nothing. One not read is kept in the `reviews_parts` cursor with its
  merge time, as its listing gave it, and the reads of it tried; at the third it is
  `parts-failed`, a line its merge time can always write. The cursor's pull requests and the
  listing take turns to go first, so a retry gets the next collection's first requests and the
  listing every other collection's: with a limit that leaves a request for the pull request
  after the allowance check, each is read or `parts-failed` within a few collections. A pull
  request in the cursor is finished even once it has left the window, and no span is recorded
  while one is left.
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
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.disk.steps import doing
from botcore.commands.gate_outcome import github
from botcore.commands.gate_outcome import main as main_source
from botcore.commands.gate_outcome.block import PART_FENCE, Read, read_body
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
PARTS_ATTEMPTS = 3  # reads of a pull request's parts tried before it is `parts-failed`
# Unreadable reasons an older collector may have recorded that a newer reader can resolve
# (e.g. a parts header read pre-0.22.0 as `header`, a widened v1 finding such as a declined
# blocker as `finding`, or parts left unreadable/failed).
REREAD_WHY = frozenset({"finding", "header", "parts-unread", "parts-failed"})


def _can_reread(held: dict | None) -> bool:
    """Whether a held review line was recorded as unreadable under older rules for a reason
    this reader may now resolve."""
    return (
        held is not None
        and held["v"] < REVIEW_RULES
        and held["status"] == "unreadable"
        and held["why"] in REREAD_WHY
    )


def _needs_read(record: Record, number: int) -> bool:
    """Whether a pull request is not yet in `record` or holds a retryable older unreadable line."""
    held = record.reviews.get(f"review:{number}")
    return held is None or _can_reread(held)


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
    parts: dict | None = None  # local cursor: those whose parts are left, and whose turn is first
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


def needs_parts(pull: dict) -> bool:
    """Whether a merged pull request's body is a header with parts, whose comments must be read."""
    return read_body(pull.get("body")).why == "parts-unread"


@dataclass
class Left:
    """A pull request whose parts are left for a later collection: when it merged, as its
    listing gave it, and how many reads of it were tried."""

    merged_at: str | None
    attempts: int = 0


def parts_pending(raw: object) -> tuple[dict[int, Left], bool]:
    """The pull requests a saved `reviews_parts` cursor leaves, in order, and whether they go
    before the listing: `{"pending": [{"pr", "merged_at", "attempts"}], "pending_first"}`. Only
    metadata is kept; the body and comments are read afresh. An entry without a merge time,
    and any other shape, gives none: no released collector wrote one."""
    found: dict[int, Left] = {}
    if not isinstance(raw, dict):
        return found, True
    pending = raw.get("pending")
    for entry in pending if isinstance(pending, list) else []:
        number = entry.get("pr") if isinstance(entry, dict) else None
        if type(number) is not int or number <= 0 or number in found:
            continue
        merged, attempts = entry.get("merged_at"), entry.get("attempts")
        if parse_time(merged) is None:
            continue
        found[number] = Left(
            merged, attempts if type(attempts) is int and 0 <= attempts <= PARTS_ATTEMPTS else 0
        )
    first = raw.get("pending_first")
    return found, first if isinstance(first, bool) else True


def author_comments(gh: GitHub, pull: dict) -> list[str]:
    """The bodies of the comments the pull request's author wrote on it that may hold a part,
    oldest first, every page from the first: only the author's may. It raises as
    `GitHub.get_list` does, and keeps nothing of a read a limit stopped."""
    user = pull.get("user")
    author = user.get("login") if isinstance(user, dict) else None
    if not isinstance(author, str):
        raise github.SourceUnreadable(
            f"pull request #{pull['number']} has no user.login to tell its parts by"
        )
    held: list[str] = []
    page = 1
    while True:
        listed = gh.get_list(f"issues/{pull['number']}/comments", per_page=PAGE, page=page)
        for comment in listed:
            if not isinstance(comment, dict) or not isinstance(comment.get("body"), str):
                raise github.SourceUnreadable(
                    f"a comment on pull request #{pull['number']} has no body"
                )
            writer = comment.get("user")
            if isinstance(writer, dict) and writer.get("login") == author:
                if PART_FENCE in comment["body"]:  # a comment that holds no part is passed over
                    held.append(comment["body"])
        if len(listed) < PAGE:
            return held
        page += 1


def review_line(  # noqa: PLR0913 - the line's inputs
    pull: dict,
    at: str,
    held: dict | None,
    known: Known | None = None,
    seen: dict[str, set[str]] | None = None,
    comments: Callable[[], list[str]] | None = None,
) -> dict | None:
    """The line to write for a merged pull request, or None when the record has it already.
    `comments` reads the author's comments, asked only for a header with parts the record does
    not hold yet: that header's digest binds its parts, so the same header is the same record."""
    number, merged = pull.get("number"), pull.get("merged_at")
    if type(number) is not int or parse_time(merged) is None:
        return None
    read = read_body(pull.get("body"))
    if _can_reread(held):
        assert held is not None
        if read.why == "parts-unread":
            if comments is None:
                return None
            read = read_body(pull.get("body"), comments)
        if read.status == "reviewed":
            upgraded = _line(pull, at, read, known, seen)
            if upgraded is not None and held["block"] is not None and read.digest != held["block"]:
                upgraded = checked_evidence({**upgraded, "edited": True})
            return upgraded
        # Still not readable under current rules: record that REVIEW_RULES checked it so neither
        # this machine nor another re-fetches it until rules advance again. Keep the newly read
        # `why` and `block` digest when the block matches (or was None) so a later listing does
        # not falsely flag the untouched pull request as edited.
        updated = {**held, "v": REVIEW_RULES, "at": at}
        if read.status == "unreadable" and held["block"] in (None, read.digest):
            updated["why"] = read.why
            updated["block"] = read.digest
        return checked_evidence(updated)
    if held is not None and held["block"] is None and held["why"] == "parts-failed":
        return None  # written with no body read: there is no first block to tell an edit from
    if held is not None:  # the same block, whether the record could hold it whole or not
        same = held["block"] == read.digest and (
            held["status"] == read.status
            or held["why"] == "too-large"
            or read.why == "parts-unread"
        )
        if same or held["edited"]:
            return None
        return {**held, "at": at, "edited": True}  # the first read stays; the edit is noted
    if read.why == "parts-unread" and comments is not None:
        read = read_body(pull.get("body"), comments)
    return _line(pull, at, read, known, seen)


def parts_failed(pull: dict, at: str) -> dict | None:
    """The line for a header with parts whose comments PARTS_ATTEMPTS reads could not read:
    `parts-failed`. Its block is the header's, as a read would keep it, or none when no body was
    read; `pull` needs only its number and merge time."""
    header = read_body(pull.get("body"))
    return _line(pull, at, Read("unreadable", "parts-failed", digest=header.digest), None, None)


def _line(
    pull: dict, at: str, read: Read, known: Known | None, seen: dict[str, set[str]] | None
) -> dict | None:
    number, merged = pull.get("number"), pull.get("merged_at")
    if type(number) is not int or parse_time(merged) is None:
        return None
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
    parts: object = None,
) -> ReviewsRead:  # fmt: skip
    """The `reviews` source, start to end. `parts` is the `reviews_parts` cursor an earlier
    collection left: the pull requests whose parts are still to read, each read whole and afresh
    in one collection, and whether they go before the listing this time. Each is finished even
    if it has since left the window, as the listing that left it took it in, so a span is only
    recorded with none of them left."""
    proofs, proof_entry = read_proofs(repo, record, at, known, seen)
    out = ReviewsRead("read", proofs=proof_entry, lines=list(proofs))
    left, pending_first = parts_pending(parts)
    pending_first = pending_first and bool(left)  # with none left, the listing's turn is first
    reading = _Parts(gh, record, at, known, seen, [], dict(left))

    def pending_turn() -> bool:
        for number in left:
            reading.again(number)
        return reading.stop is None and not reading.pending.keys() & left.keys()

    def listing_turn() -> _Listing:
        return _list(reading, start, now, continuation, set(left))

    def reread_turn() -> bool:
        numbers = sorted(
            line["pr"]
            for line in record.reviews.values()
            if _can_reread(line)
            and line["pr"] not in reading.done
            and line["pr"] not in reading.pending
        )
        for number in numbers:
            reading.reread(number)
        return reading.stop is None and not (reading.pending.keys() & set(numbers))

    if pending_first:
        pending_done = pending_turn()
        listing = listing_turn()
    else:
        listing = listing_turn()
        pending_done = listing.absent is None and pending_turn()
    # Whichever turn did not finish goes first next time; the cursor keeps none once both did.
    reading.first = pending_first if pending_done and listing.finished else not pending_first
    if listing.absent is not None:
        return _absent(out, reading, listing.absent)
    out.found = len(listing.pulls)
    out.span_start, out.span_end = listing.span_start, listing.span_end
    if listing.stopped is not None:  # the listing's own cursor goes on from where it stopped
        out.parts = reading.cursor()
        out.lines += reading.reviews
        out.reviews_added = len(reading.reviews)
        out.edited += reading.edited
        out.listed = listing.whole and not reading.pending
        out.status, out.why = "partly", _stopped(listing.stopped)
        out.reached = getattr(listing.stopped, "reached",
                              {"pages": 0, "pull_requests": len(listing.pulls)})  # fmt: skip
        out.continuation = getattr(listing.stopped, "continuation", None)
        return out
    if reading.stop is not None:  # no request after it; a listing not run is run again next time
        out.parts = reading.cursor()
        out.lines += reading.reviews
        out.reviews_added = len(reading.reviews)
        out.edited += reading.edited
        out.listed = listing.whole and not reading.pending
        out.status, out.why = "partly", _stopped(reading.stop)
        out.reached = {"pages": 0, "pull_requests": len(reading.done),
                       "parts_left": len(reading.pending)}  # fmt: skip
        return out
    # Refresh deferred issues before revisiting historical unreadable reviews so a large upgrade
    # backlog cannot starve issue updates under a bounded request limit.
    numbers = sorted({*deferred_issues(record, reading.reviews), *(extra_issues or [])})
    issues, failure = read_issues(gh, repo, record, numbers, at)
    out.issues = {"found": len(numbers), "added": len(issues)}
    if not isinstance(failure, Stop):
        reread_done = reread_turn()
        if not reread_done:
            reading.first = True
    out.parts = reading.cursor()
    out.lines += reading.reviews
    out.lines += issues
    out.reviews_added = len(reading.reviews)
    out.edited += reading.edited
    out.listed = listing.whole and not reading.pending
    if reading.stop is not None:
        out.status, out.why = "partly", _stopped(reading.stop)
        out.reached = {"pages": 0, "pull_requests": len(reading.done),
                       "parts_left": len(reading.pending)}  # fmt: skip
        return out
    if failure is not None:
        out.status = "partly"
        out.why = (
            _stopped(failure)
            if isinstance(failure, Stop)
            else f"github: the issues deferred findings name could not all be read ({failure})"
        )
    elif reading.pending:
        out.status, out.why = "partly", reading.unread or _LEFT
    elif reading.reread_failed:
        out.status, out.why = "partly", reading.reread_failed
    return out


_LEFT = "requests: a review's parts are left for the next collection's requests"


@dataclass
class _Listing:
    """The listing's turn: the pull requests it listed, whether it reached its end and its span,
    the limit that stopped it, why GitHub could not be read at all, and whether the turn finished:
    every pull request it took was read or recorded."""

    pulls: list[dict] = field(default_factory=list)
    whole: bool = False
    span_start: datetime | None = None
    span_end: datetime | None = None
    stopped: Stop | None = None
    absent: str | None = None
    finished: bool = False


def _list(
    reading: _Parts, start: datetime, now: datetime, continuation: object, left: set[int]
) -> _Listing:
    """The listing's turn: none once a limit has stopped the collection. Every pull request
    listed that needs no comment is read first, and costs nothing more; those whose parts are to
    read come after, each with the listing's body. Those in the cursor are passed over: theirs is
    the other turn."""
    found = _Listing()
    if reading.stop is not None:
        return found
    try:
        found.pulls, found.whole, found.span_start, found.span_end = _pulls(
            reading.gh, start, now, continuation
        )
    except Stop as stop:  # what was listed is read; the next collection goes on
        found.pulls, found.stopped = getattr(stop, "listed", []), stop
    except github.ServiceUnavailable as exc:
        found.absent = f"gh: GitHub could not be read ({exc})"
        return found
    except (github.SourceUnreadable, github.NotFound) as exc:
        found.absent = f"github: GitHub's pull requests could not be read ({exc})"
        return found
    ordered = sorted(found.pulls, key=lambda p: p["number"])
    listed = [p for p in ordered if p["number"] not in reading.done and p["number"] not in left]
    waiting = [p for p in listed if needs_parts(p)
               and _needs_read(reading.record, p["number"])]  # fmt: skip
    later = {p["number"] for p in waiting}
    for pull in listed:
        if pull["number"] not in later:
            reading.plain(pull)
    if found.stopped is not None:  # the limit is reached: they wait for the next collection
        reading.stop = found.stopped
    for pull in waiting:
        reading.listed(pull)
    found.finished = reading.stop is None and not later & reading.pending.keys()
    return found


@dataclass
class _Parts:
    """One collection's reading of the pull requests whose parts it reads, each whole in it or
    not at all: their lines go to `reviews`, and `pending` is the `reviews_parts` cursor, those
    still to read with their merge time and the reads of each tried."""

    gh: GitHub
    record: Record
    at: str
    known: Known | None
    seen: dict[str, set[str]] | None
    reviews: list[dict]
    pending: dict[int, Left]
    first: bool = True  # the cursor's pull requests go before the next listing
    done: set[int] = field(default_factory=set)
    edited: list[int] = field(default_factory=list)
    unread: str | None = None  # why a pull request's parts were left for the next collection
    reread_failed: str | None = None  # transient error revisiting an older unreadable review
    stop: Stop | None = None  # the limit that stopped it: no request is made after it

    def cursor(self) -> dict | None:
        """The `reviews_parts` cursor to keep, metadata alone; None for none left."""
        if not self.pending:
            return None
        pending = []
        for number, left in self.pending.items():
            entry: dict = {"pr": number, "attempts": left.attempts}
            if left.merged_at is not None:
                entry["merged_at"] = left.merged_at
            pending.append(entry)
        return {"pending": pending, "pending_first": self.first}

    def plain(self, pull: dict) -> None:
        """A pull request whose comments are not needed."""
        number = pull["number"]
        self._write(review_line(pull, self.at, self.record.reviews.get(f"review:{number}"),
                                self.known, self.seen))  # fmt: skip
        self.done.add(number)

    def listed(self, pull: dict) -> None:
        """A pull request just listed whose header has parts, read with the listing's body, or
        kept for a later collection once a limit has stopped this one."""
        left = Left(pull["merged_at"])  # the listing took only a pull request with a merge time
        if self.stop is not None:
            self._keep(pull["number"], left)
        else:
            self._read(pull, left, self._used())

    def again(self, number: int) -> None:
        """A pull request left by an earlier collection: its body read afresh, then every page of
        its comments."""
        if self.stop is not None:
            return
        left = self.pending[number]
        if not _needs_read(self.record, number):  # another machine's line came first
            self.pending.pop(number, None)
            return
        used = self._used()
        try:
            pull = self.gh.get(f"pulls/{number}")
            if pull.get("number") != number:
                raise github.SourceUnreadable(f"GitHub's answer for #{number} is another's")
        except Stop as stop:
            self._stopped(number, left, None, stop, used)
            return
        except (github.ServiceUnavailable, github.SourceUnreadable, github.NotFound) as exc:
            self._failed(number, left, None, exc, used)
            return
        if parse_time(pull.get("merged_at")) is None:  # no merge to record: nothing to read
            self.pending.pop(number, None)
            self.done.add(number)
            return
        left.merged_at = left.merged_at or pull["merged_at"]
        if not needs_parts(pull):  # its body changed: no comment is needed now
            self.pending.pop(number, None)
            self.plain(pull)
            return
        self._read(pull, left, used)

    def reread(self, number: int) -> None:
        """A pull request whose held review line was unreadable under older rules: read its body
        afresh, and its comments if its header has parts."""
        if self.stop is not None or number in self.done or number in self.pending:
            return
        held = self.record.reviews.get(f"review:{number}")
        if not _can_reread(held):
            return
        assert held is not None
        used = self._used()
        try:
            pull = self.gh.get(f"pulls/{number}")
            if pull.get("number") != number:
                raise github.SourceUnreadable(f"GitHub's answer for #{number} is another's")
        except Stop as stop:
            self.stop = stop
            return
        except (github.NotFound, github.SourceUnreadable):
            # Gone or unreadable answer from GitHub: keep the held line at REVIEW_RULES so
            # future collections do not re-fetch it forever.
            self._write(checked_evidence({**held, "v": REVIEW_RULES, "at": self.at}))
            self.done.add(number)
            return
        except github.ServiceUnavailable as exc:
            self.reread_failed = self.reread_failed or (
                f"github: an unreadable review could not be re-read ({exc})"
            )
            return
        if parse_time(pull.get("merged_at")) is None:
            self._write(checked_evidence({**held, "v": REVIEW_RULES, "at": self.at}))
            self.done.add(number)
            return
        if needs_parts(pull):
            self._read(pull, Left(pull["merged_at"]), used)
        else:
            self.plain(pull)

    def _used(self) -> int | None:
        """Requests sent for pull requests and comments so far: allowance checks are not, so a
        read that only checked the allowance before the limit stopped it was not tried."""
        sent = getattr(self.gh, "sent", None)
        return sent if type(sent) is int else None

    def _read(self, pull: dict, left: Left, used: int | None) -> None:
        number = pull["number"]
        try:
            line = review_line(pull, self.at, self.record.reviews.get(f"review:{number}"),
                               self.known, self.seen,
                               partial(author_comments, self.gh, pull))  # fmt: skip
        except Stop as stop:  # a read cut off records nothing
            self._stopped(number, left, pull, stop, used)
            return
        except (github.ServiceUnavailable, github.SourceUnreadable, github.NotFound) as exc:
            self._failed(number, left, pull, exc, used)
            return
        self.pending.pop(number, None)
        self.done.add(number)
        self._write(line)

    def _stopped(  # noqa: PLR0913 - the read and what stopped it
        self, number: int, left: Left, pull: dict | None, stop: Stop, used: int | None
    ) -> None:
        """A read a limit stopped. It is an attempt when it made a request and the collection's
        own limit stopped it: one the account's allowance stopped, or that could not start, is
        not, as it says nothing of the pull request."""
        self.stop = stop
        tried = stop.why == "requests" and (used is None or self._used() != used)
        self._attempted(number, left, pull, tried=tried)

    def _failed(  # noqa: PLR0913 - the read and what failed it
        self, number: int, left: Left, pull: dict | None, exc: Exception, used: int | None
    ) -> None:
        """A read an error stopped: an attempt only when it sent a request for the pull request
        or its comments, so a failed allowance check alone is not one."""
        self.unread = f"github: a review's parts could not be read ({exc})"
        self._attempted(number, left, pull, tried=used is None or self._used() != used)

    def _attempted(self, number: int, left: Left, pull: dict | None, *, tried: bool) -> None:
        """A read that recorded nothing: kept for a later collection, and `parts-failed` at the
        PARTS_ATTEMPTS-th tried, with its body's header when one was read. One with no merge time
        to write the line with is kept, so no span is recorded while it is."""
        if tried:
            left.attempts = min(left.attempts + 1, PARTS_ATTEMPTS)
        merged = left.merged_at if pull is None else pull.get("merged_at")
        if not tried or left.attempts < PARTS_ATTEMPTS or parse_time(merged) is None:
            self._keep(number, left)
            return
        self.pending.pop(number, None)
        self.done.add(number)
        self._write(parts_failed(pull or {"number": number, "merged_at": merged}, self.at))

    def _keep(self, number: int, left: Left) -> None:
        self.pending[number] = left
        self.unread = self.unread or _LEFT

    def _write(self, line: dict | None) -> None:
        if line is not None:
            self.reviews.append(line)
            held = self.record.reviews.get(line["id"])
            if line["edited"] and not (held is not None and held["edited"]):
                self.edited.append(line["pr"])


def _absent(out: ReviewsRead, reading: _Parts, why: str) -> ReviewsRead:
    out.status, out.why = "absent", why
    out.lines += reading.reviews
    out.reviews_added, out.parts = len(reading.reviews), reading.cursor()
    out.edited += reading.edited
    return out


def _stopped(stop: Stop) -> str:
    return {
        "requests": "requests: reached the collection's limit of requests",
        "allowance": "allowance: the account's hourly GitHub allowance is down to half",
    }.get(stop.why, stop.why)
