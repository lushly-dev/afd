"""The `reviews` and `runs` sources of a collection (reviews.py, runs.py): what each read,
written into the record and its state.

A source's state keeps the spans of time it read whole (`spans`, as `[since, until]`), so a
report can tell a window every pull request merged in was read from one part of which was not.
"""

from __future__ import annotations

from datetime import datetime

from botcore.commands.gate_outcome import record
from botcore.commands.gate_outcome.collect import Collection
from botcore.commands.gate_outcome.record import parse_time, stamp
from botcore.commands.gate_outcome.report_checks import observed_jobs
from botcore.commands.gate_outcome.reviews import read_reviews
from botcore.commands.gate_outcome.runs import read_runs

CONTINUATION_KEY = "reviews_continuation"
PARTS_KEY = "reviews_parts"  # the numbers of the pull requests whose parts are left


def _iso(moment: datetime) -> str:
    return stamp(moment)


def add_span(entry: dict, held: object, start: datetime, end: datetime) -> None:
    """`entry["spans"]`: the spans `held` lists and [start, end], merged."""
    spans = []
    for span in held.get("spans", []) if isinstance(held, dict) else []:
        if isinstance(span, list) and len(span) == 2:  # noqa: PLR2004
            begun, ended = parse_time(span[0]), parse_time(span[1])
            if begun is not None and ended is not None:
                spans.append((begun, ended))
    spans.append((start, end))
    merged: list[list[datetime]] = []
    for begun, ended in sorted(spans):
        if merged and begun <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], ended)
        else:
            merged.append([begun, ended])
    entry["spans"] = [[_iso(begun), _iso(ended)] for begun, ended in merged]


def spans_of(entry: object) -> list[tuple[datetime, datetime]]:
    found = []
    for span in entry.get("spans", []) if isinstance(entry, dict) else []:
        if isinstance(span, list) and len(span) == 2:  # noqa: PLR2004
            begun, ended = parse_time(span[0]), parse_time(span[1])
            if begun is not None and ended is not None:
                found.append((begun, ended))
    return found


def collect_reviews(
    collection: Collection, repo: str, extra_issues: list[int], *, rebuild: bool = False
) -> dict:
    """The `reviews` source: its entry in the result."""
    at = stamp(record.now())
    if rebuild:
        collection.state.pop(CONTINUATION_KEY, None)
        collection.state.pop(PARTS_KEY, None)
    continuation = collection.state.get(CONTINUATION_KEY)
    seen = observed_jobs(collection.record)
    read = read_reviews(
        collection.gh, repo, collection.record, collection.start,
        collection.now, at, extra_issues,
        known=collection.known, seen=seen, continuation=continuation,
        parts=collection.state.get(PARTS_KEY),
    )  # fmt: skip
    collection._write(read.lines)  # noqa: SLF001 - the collection's own writer
    held = collection.state.get("reviews")
    entry: dict = {"status": read.status, "at": at}
    if read.why:
        entry["why"] = read.why
    if read.continuation is not None:
        collection.state[CONTINUATION_KEY] = read.continuation
    elif read.listed:
        collection.state.pop(CONTINUATION_KEY, None)
    if read.parts is not None:
        collection.state[PARTS_KEY] = read.parts
    else:
        collection.state.pop(PARTS_KEY, None)
    if read.listed:
        add_span(entry, held, read.span_start or collection.start, read.span_end or collection.now)
    elif isinstance(held, dict) and held.get("spans"):
        entry["spans"] = held["spans"]
    collection.state["reviews"] = entry
    source: dict = {"source": "reviews", "status": read.status}
    if read.status != "absent" or read.found:
        source.update(found=read.found, added=read.reviews_added)
    source["proofs"] = read.proofs
    if read.issues:
        source["issues"] = read.issues
    if read.edited:
        source["edited"] = read.edited
    if read.reached:
        source["reached"] = read.reached
    if read.why:
        source["why"] = read.why
    return source


def collect_runs(collection: Collection, repo: str) -> dict:
    """The `runs` source: its entry in the result."""
    at = stamp(record.now())
    read = read_runs(
        repo, collection.record, collection.start, collection.now, at, known=collection.known
    )
    collection._write(read.lines)  # noqa: SLF001 - the collection's own writer
    held = collection.state.get("runs")
    entry: dict = {"status": read.status, "at": at}
    if read.why:
        entry["why"] = read.why
    if read.status == "read":
        add_span(entry, held, collection.start, collection.now)
    elif isinstance(held, dict) and held.get("spans"):
        entry["spans"] = held["spans"]
    collection.state["runs"] = entry
    source: dict = {"source": "runs", "status": read.status}
    if read.status == "read":
        source.update(found=read.found, added=len(read.lines))
    if read.unreadable:
        source["unreadable"] = read.unreadable
    if read.why:
        source["why"] = read.why
    return source
