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
from datetime import datetime
from pathlib import Path

from botcore.commands.disk.steps import doing
from botcore.commands.gate_outcome import github
from botcore.commands.gate_outcome import main as main_source
from botcore.commands.gate_outcome.block import read_body
from botcore.commands.gate_outcome.evidence import (
    ISSUE_RULES,
    PROOF_RULES,
    REVIEW_RULES,
    checked_evidence,
    safe_name,
)
from botcore.commands.gate_outcome.github import GitHub, Stop
from botcore.commands.gate_outcome.record import Record, parse_time, repo_folder

PROOF_ENV = "BOTCORE_PROOF_STATE"
PROOF_FILE = "proofs.jsonl"
PROOF_VERSION = 1  # the proof record's version this botcore reads
PAGE = 100
BATCH = 40  # issues asked for in one GraphQL request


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


def review_line(pull: dict, at: str, held: dict | None) -> dict | None:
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
        "findings": read.findings,
    }  # fmt: skip
    kept = checked_evidence(line)
    if kept is None and read.status == "reviewed":  # a block findings.mjs takes, too large here
        kept = checked_evidence({**line, "status": "unreadable", "why": "too-large",
                                 "block": read.digest, "passes": [], "findings": []})  # fmt: skip
    return kept


def _pulls(gh: GitHub, start: datetime, now: datetime, pages: list[int]) -> tuple[list[dict], bool]:
    """The pull requests merged from `start` to `now`, and whether every page was read. A
    limit reached part way raises Stop with what was listed so far in `stop.listed`; `pages`
    counts the pages read."""
    merged: list[dict] = []
    page = 1
    while True:
        try:
            listed = gh.get_list("pulls", state="closed", sort="updated", direction="desc",
                                 per_page=PAGE, page=page)  # fmt: skip
        except Stop as stop:
            stop.listed = merged  # type: ignore[attr-defined]
            raise
        pages[0] = page
        for pull in listed:
            moment = parse_time(pull.get("merged_at")) if isinstance(pull, dict) else None
            if moment is not None and start <= moment <= now:
                merged.append(pull)
        updated = [parse_time(p.get("updated_at")) for p in listed if isinstance(p, dict)]
        oldest = min((u for u in updated if u is not None), default=None)
        if len(listed) < PAGE or oldest is None or oldest < start:
            return merged, True
        page += 1


def read_proofs(repo: str, record: Record, at: str) -> tuple[list[dict], dict]:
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
        line = checked_evidence({
            "id": f"proof:{raw.get('run')}", "kind": "proof", "v": PROOF_RULES, "at": at,
            "run": raw.get("run"), "started": raw.get("at"), "tree": raw.get("tree"),
            "commit": raw.get("commit"), "source": raw.get("source"),
            "check": _clip(raw.get("check")), "steps": [_clip(step) for step in steps],
            "items": raw.get("items"),
        })  # fmt: skip
        if line is None:
            unreadable += 1
        elif line["id"] not in record.proofs and all(line["id"] != held["id"] for held in lines):
            lines.append(line)
    entry: dict = {"status": "read", "found": found, "added": len(lines)}
    if unreadable:
        entry["unreadable"] = unreadable
    return lines, entry


def _clip(value: object) -> object:
    """A proof's check or command as the record keeps it: at most 300 characters, so a long
    one (a `node --test` over many files) never costs the run its line."""
    return value[:300] if isinstance(value, str) else value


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
) -> ReviewsRead:  # fmt: skip
    """The `reviews` source, start to end."""
    proofs, proof_entry = read_proofs(repo, record, at)
    out = ReviewsRead("read", proofs=proof_entry, lines=list(proofs))
    pages = [0]
    stopped: Stop | None = None
    try:
        pulls, out.listed = _pulls(gh, start, now, pages)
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
        line = review_line(pull, at, record.reviews.get(f"review:{pull['number']}"))
        if line is not None:
            reviews.append(line)
            if line["edited"]:
                out.edited.append(line["pr"])
    out.lines += reviews
    out.reviews_added = len(reviews)
    if stopped is not None:
        out.status, out.why = "partly", _stopped(stopped)
        out.reached = {"pages": pages[0], "pull_requests": len(pulls)}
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
