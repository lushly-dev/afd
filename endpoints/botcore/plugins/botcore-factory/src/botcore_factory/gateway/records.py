"""The gateway's records: the audit (G1), review records (G2) and events (G3).

The audit answers "who did this" from AFD's journal (and any seeded rows), and lists writes
GitHub reports that the journal does not hold: on an issue while a gateway claim held it, and on
the bot's pull requests. Events are derived from the same GitHub reads, and each consumer is
given an event once.
"""

from __future__ import annotations

import asyncio
import dataclasses
import re
from collections.abc import Callable, Collection
from datetime import datetime
from typing import Any

from afd import Actor, CommandResult, JournalRecord, error, success
from afd.core.journal import JournalEntry

from botcore_factory.gateway import (
    maintenance,
    service_merge,
    service_security_reviews,
    writers,
)
from botcore_factory.gateway.claims import (
    CLAIM,
    RELEASE,
    iso,
    parse_time,
)
from botcore_factory.gateway.claims import markers as claim_markers
from botcore_factory.gateway.claims import void as voided_attempts
from botcore_factory.gateway.github import FEED_SIZE
from botcore_factory.gateway.retained_scope import require_writable
from botcore_factory.gateway.reviews import REVIEW, lane_name, lane_refusal, review_key
from botcore_factory.gateway.service import Gateway, refuse
from botcore_factory.gateway.state import read_journal

#: The commands that write, which the audit lists.
WRITE_COMMANDS = {
    "issue-claim",
    "issue-release",
    "issue-label",
    "issue-set",
    "issue-state",
    "issue-comment",
    "issue-create",
    "branch-push",
    "ref-publish",
    "evidence-publish",
    "ref-delete",
    "pr-open",
    "pr-review-parts",
    "verification-record",
    "pr-merge",
    "pr-dequeue",
    "pr-revert",
    "workflow-rerun",
    "variable-set",
    "review-record",
    "writer-issue",
    "writer-revoke",
    "issue-reserve",
    "issue-reservation-release",
    "issue-claim-recover",
}
EVENT_KINDS = (
    "pr-merged",
    "checks-passed",
    "checks-failed",
    "checks-stalled",
    "owner-commented",
    "outside-write",
)
_PULL_COMMANDS = {"pr-open", "pr-review-parts", "pr-merge", "pr-dequeue", "workflow-rerun"}


def _targets(entry: JournalEntry, heads: dict[str, int]) -> list[str]:
    """What a journaled write touched, from its input and result."""
    data = entry.input if isinstance(entry.input, dict) else {}
    result = _result(entry).get("data")
    result = result if isinstance(result, dict) else {}
    command = entry.command
    if command in _PULL_COMMANDS:
        number = data.get("number") or result.get("number")
        return [f"pr#{number}"] if number else []
    if command == "pr-revert":
        return [f"pr#{n}" for n in data.get("numbers", [])]
    if command in {"verification-record", "review-record"}:
        head = data.get("head")
        return [f"pr#{heads[head]}"] if head in heads else [f"head:{head}"]
    if command in {"branch-push", "ref-publish", "ref-delete"}:
        return [data.get("ref", "")]
    if command == "issue-create":  # The new issue's number is in the result only.
        number = result.get("number")
        return [f"issue#{number}"] if _number(number) else []
    if "numbers" in data:
        return [f"issue#{n}" for n in data["numbers"]]
    if "number" in data:
        if command == "issue-comment" and (
            result.get("targetKind") == "pr" or "/pull/" in str(result.get("url") or "")
        ):
            return [f"pr#{data['number']}"]
        return [f"issue#{data['number']}"]
    return []


def _number(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


#: The input fields the audit reads (`_targets`, `journal_rows`), each with the check its value
#: must pass to be kept.
def _text(value: Any) -> bool:
    return isinstance(value, str)


def _numbers(value: Any) -> bool:
    return isinstance(value, list) and all(_number(n) for n in value)


#: An ordinary claim attempt's id, which the gateway made (``ordinary_claim.begin``).
_ATTEMPT = re.compile(r"[0-9a-f]{32}")

_AUDIT_INPUT: dict[str, Callable[[Any], bool]] = {
    "repo": _text,
    "number": _number,
    "numbers": _numbers,
    "head": _text,
    "ref": _text,
    "cancel": lambda value: isinstance(value, bool),
    # issue-state's direction, so the audit tells a close from a reopen (#4043).
    "state": lambda value: value in ("open", "closed"),
}


def audit_record(record: JournalRecord) -> JournalRecord:
    """The journal's redaction: keep only what the audit reads.

    The gateway journals refused writes too, such as an `issue-create` refused with
    `SECRET_IN_BODY`, so an input is never kept whole: only the audit's fields of the right type
    (`repo`, `number`, `numbers`, `head`, `ref`, `cancel`, `state`) and whether an
    `evidence-publish` was `checkOnly`, which the audit leaves out (#5456), and of the result only
    `success`, an error's `code`, a pull request `number` and whether a cancel `dequeued` it
    (#2809), from its data or, when it was refused after writing (`HEAD_MOVED`,
    `STILL_QUEUED`), from the error's details (#4047). The actor, timestamp and trace ID stay;
    the tape goes.
    """
    data = record.input if isinstance(record.input, dict) else {}
    kept_input = {
        key: data[key] for key, check in _AUDIT_INPUT.items() if key in data and check(data[key])
    }
    if record.command == "evidence-publish" and data.get("check_walkthrough") is not None:
        kept_input["checkOnly"] = True  # The fact alone, never the pilot's receipt.
    if record.command == "issue-claim-recover" and _ATTEMPT.fullmatch(str(data.get("attempt"))):
        kept_input["attempt"] = data["attempt"]  # The gateway's own id for it (#5501).
    result = record.result if isinstance(record.result, dict) else {}
    kept_result: dict[str, Any] = {"success": result.get("success") is True}
    outcome = result.get("data")
    if isinstance(outcome, dict):
        kept = {
            **({"number": outcome["number"]} if _number(outcome.get("number")) else {}),
            **(
                {"dequeued": outcome["dequeued"]}
                if isinstance(outcome.get("dequeued"), bool)
                else {}
            ),
            # Whether a recovery was only opened ("settling") or decided ("resolved", "lapsed").
            **(
                {"state": outcome["state"]}
                if record.command == "issue-claim-recover"
                and outcome.get("state") in ("settling", "resolved", "lapsed")
                else {}
            ),
            **(
                {"targetKind": "pr"}
                if record.command == "issue-comment"
                and isinstance(outcome.get("url"), str)
                and "/pull/" in outcome["url"]
                else {}
            ),
        }
        if kept:
            kept_result["data"] = kept
    failure = result.get("error")
    if isinstance(failure, dict) and isinstance(failure.get("code"), str):
        kept_result["error"] = {"code": failure["code"]}
        details = failure.get("details")
        if isinstance(details, dict) and isinstance(details.get("dequeued"), bool):
            kept_result["error"]["dequeued"] = details["dequeued"]
    return dataclasses.replace(record, input=kept_input, result=kept_result, tape=None)


def _result(entry: JournalEntry) -> dict[str, Any]:
    result: Any = entry.result
    if hasattr(result, "model_dump"):
        result = result.model_dump(mode="json", exclude_none=True)
    return result if isinstance(result, dict) else {}


def _actor(actor: Actor | None) -> dict[str, Any]:
    if actor is None:
        return {}
    row: dict[str, Any] = {"kind": actor.kind, "id": actor.id}
    if actor.on_behalf_of:
        row["onBehalfOf"] = actor.on_behalf_of
        row["onBehalfOfAsserted"] = True  # The caller's word; the token names only id and kind.
    return {key: value for key, value in row.items() if value is not None}


def journal_rows(
    gateway: Gateway, repo: str, *, since: datetime | None = None
) -> list[dict[str, Any]]:
    heads = {pull["head"]: pull["number"] for pull in gateway.scans.cached_pulls(repo)}
    rows = [{**row, "targets": [row["target"]]} for row in gateway.state.get("auditSeed", [])]
    for entry in read_journal(gateway.state.journal_dir, since=since):
        if entry.command not in WRITE_COMMANDS:
            continue
        if isinstance(entry.input, dict) and entry.input.get("repo") not in (None, repo):
            continue
        if isinstance(entry.input, dict) and entry.input.get("checkOnly"):
            continue  # It read, so it is no write to audit.
        targets = _targets(entry, heads)
        rows.append(
            {
                "timestamp": entry.timestamp,
                "command": entry.command,
                "actor": _actor(entry.actor),
                "target": targets[0] if targets else None,
                "targets": targets,
                "success": bool(_result(entry).get("success")),
                # issue-state's direction: a close and a reopen read apart (#4043).
                **(
                    {"state": entry.input["state"]}
                    if entry.command == "issue-state"
                    and isinstance(entry.input, dict)
                    and entry.input.get("state") in ("open", "closed")
                    else {}
                ),
            }
        )
    rows.sort(key=lambda row: row["timestamp"])
    for seq, row in enumerate(rows, start=1):
        row["seq"] = seq
    return rows


#: What ``outside`` never compares, said with every audit so an empty list is not read as
#: "nothing else was written" (lushly-dev/afd#3964).
NOT_COVERED = (
    "issues while no claim held them, and issues never claimed through the gateway",
    "pull requests not the bot's: the bot's open ones, its latest closed ones and, with since, "
    "those the gateway opened in the window",
    "branch pushes to anything but the bot's open pull requests",
    "refs outside refs/heads",
    "repository settings, releases, tags and workflow runs started elsewhere",
    "claims written by the cutover's legacy account, not the gateway's bot",
    "claim markers older than an issue's latest 100 comments, so such a claim's span starts late",
)
_CLAIM_COMMANDS = {"issue-claim", "issue-release"}

Span = tuple[datetime, datetime | None]


def claim_spans(issue: dict[str, Any], config: Any, void: Collection[str]) -> list[Span]:
    """When a gateway claim held ``issue``, from its claim and release markers (what GitHub
    holds, not when a command started): a claim opens a span, a renewal by the same branch
    extends it, a release ends it (a retried release changes nothing), and a lease that ran out
    or the issue's last close ends it there. An open span (``None``) still holds. A claim whose
    attempt is in ``void`` held nothing."""
    spans: list[Span] = []
    held: dict[str, tuple[datetime, datetime]] = {}  # branch: (start, leaseUntil)
    closed = parse_time(issue.get("lastClosedAt"))

    def close(branch: str, end: datetime) -> None:
        start, until = held.pop(branch)
        spans.append((start, min(end, until)))

    comments = sorted(issue.get("comments", []), key=lambda c: c.get("at") or "")
    for comment in comments:
        at = parse_time(comment.get("at"))
        if at is None or comment.get("author") != config.bot:
            continue
        for kind, value in claim_markers(comment.get("body", "")):
            if kind == CLAIM and str(value.get("commitId")) in void:
                continue
            branch = str(value.get("branch", ""))
            if kind == CLAIM and (until := parse_time(value.get("leaseUntil"))) is not None:
                if branch in held and held[branch][1] < at:
                    close(branch, held[branch][1])  # Lapsed before it was claimed again.
                elif branch in held and closed is not None and held[branch][0] <= closed < at:
                    close(branch, closed)  # Claimed again after a reopen: a span of its own.
                start = held[branch][0] if branch in held else at
                held[branch] = (start, until)
            elif kind == RELEASE and branch in held:
                close(branch, at)
    spans.extend((start, until) for start, until in held.values())
    out: list[Span] = []
    for start, end in spans:
        if closed is not None and start <= closed and (end is None or closed < end):
            end = closed
        out.append((start, end))
    return out


def _within(at: datetime | None, spans: list[Span], now: datetime) -> bool:
    if at is None:  # GitHub gave no time: count it while a claim holds the issue now.
        return any(end is None or end > now for _, end in spans)
    return any(start <= at and (end is None or at <= end) for start, end in spans)


def _claimed_issues(gateway: Gateway, repo: str, start: datetime | None) -> dict[str, list[Span]]:
    """Each issue a gateway claim held, with its spans: every issue in the scan, and with
    ``start`` every issue a claim or release command named since then (one that failed part-way
    too, which may have written its marker), read from GitHub when the scan lacks it."""
    issues = {issue["number"]: issue for issue in gateway.scans.cached_issues(repo)}
    if start is not None:
        for row in journal_rows(gateway, repo, since=start):
            if row["command"] not in _CLAIM_COMMANDS:
                continue
            for target in row["targets"]:
                if isinstance(target, str) and target.startswith("issue#"):
                    number = int(target.removeprefix("issue#"))
                    if number not in issues and (found := gateway.github.issue(repo, number)):
                        issues[number] = found
    claimed = {}
    void = voided_attempts(gateway.state)
    for number, issue in issues.items():
        spans = claim_spans(issue, gateway.config, void)
        if spans:
            claimed[f"issue#{number}"] = spans
    return claimed


def _bot_pulls(gateway: Gateway, repo: str, start: datetime | None) -> set[str]:
    """The bot's pull requests: those in the scan, and with ``start`` each the gateway opened
    since then (``pr-open``), which a scan of the latest closed ones may have lost."""
    pulls = {
        f"pr#{pull['number']}"
        for pull in gateway.scans.cached_pulls(repo)
        if pull.get("author") == gateway.config.bot
    }
    if start is not None:
        for row in journal_rows(gateway, repo, since=start):
            if row["command"] == "pr-open" and row["success"]:
                pulls.update(t for t in row["targets"] if isinstance(t, str))
    return pulls


def outside_writes(
    gateway: Gateway, repo: str, since: str | None, *, include_pulls: bool = True
) -> list[dict[str, Any]]:
    """Writes GitHub reports that did not come through the gateway: on an issue while a
    gateway claim held it, and on the bot's pull requests."""
    return outside_report(gateway, repo, since, include_pulls=include_pulls)[0]


def outside_report(
    gateway: Gateway, repo: str, since: str | None, *, include_pulls: bool = True
) -> tuple[list[dict[str, Any]], str | None]:
    """``outside_writes``, and the time from which it is whole when a feed it reads was cut at
    ``FEED_SIZE`` items after ``since`` (None when nothing in the window was cut)."""
    bot, start, now = gateway.config.bot, parse_time(since), gateway.now()
    claimed = _claimed_issues(gateway, repo, start)
    pulls = _bot_pulls(gateway, repo, start) if include_pulls else set()

    def counted(target: str, at: str | None) -> bool:
        if target in pulls:
            return True
        return target in claimed and _within(parse_time(at) if at else None, claimed[target], now)

    found = []
    events = gateway.github.issue_events(repo)
    comments = gateway.github.comment_feed(repo)
    for event in events:
        if counted(event["target"], event.get("at")) and event.get("by") != bot:
            found.append({key: event.get(key) for key in ("at", "kind", "target", "by", "label")})
    for comment in comments:
        if counted(comment["target"], comment.get("at")) and comment.get("by") != bot:
            found.append(
                {
                    "at": comment["at"],
                    "kind": "commented",
                    "target": comment["target"],
                    "by": comment.get("by"),
                }
            )
    whole_from = None
    # Each feed is its latest FEED_SIZE items by the time it is sorted on: events by when they
    # happened, comments by when they were last updated (an old edited comment sorts first).
    for feed, key in ((events, "at"), (comments, "updated")):
        times = [t for row in feed if (t := parse_time(row.get(key) or row.get("at"))) is not None]
        if len(feed) >= FEED_SIZE and times and (start is None or min(times) > start):
            oldest = min(times)
            whole_from = oldest if whole_from is None else max(whole_from, oldest)
    open_bot_pulls = (
        [
            pull
            for pull in gateway.scans.cached_pulls(repo)
            if pull.get("author") == bot and pull.get("state") == "open"
        ]
        if include_pulls
        else []
    )
    if open_bot_pulls:
        # Unscoped by `since`: a branch-push older than `since` still marks an open bot PR as
        # gateway-owned. Bounded by journal.keepDays and skipped whenever no bot PR is open.
        pushed = {
            row["target"]: row
            for row in journal_rows(gateway, repo)
            if row["command"] == "branch-push" and row["success"]
        }
        for pull in open_bot_pulls:
            ref = f"refs/heads/{pull.get('branch')}"
            if ref not in pushed:
                continue
            head = gateway.github.ref(repo, ref)
            if head != pull["head"]:
                # The scan may be from before the gateway's own push or a merge the queue made:
                # confirm with a fresh read that the pull request is still open at another head.
                current = gateway.github.pull(repo, pull["number"])
                if current and gateway.pull_state(current) == "open" and head != current["head"]:
                    found.append({"at": None, "kind": "pushed", "target": f"pr#{pull['number']}"})
    found = [
        {key: value for key, value in row.items() if value is not None}
        for row in found
        if start is None
        or row.get("at") is None
        or (parsed := parse_time(row["at"])) is None
        or parsed >= start
    ]
    rows = sorted(found, key=lambda row: row.get("at") or "")
    return rows, iso(whole_from) if whole_from is not None else None


def gateway_audit(
    gateway: Gateway, repo: str, filters: dict[str, Any], limit: int, cursor: str | None
) -> CommandResult[Any]:
    gateway.repo(repo)
    try:
        start = parse_time(filters.get("since"))
    except ValueError:
        raise refuse(
            "VALIDATION_ERROR",
            f"since {filters['since']!r} is not an ISO 8601 time",
            "Pass a time such as 2030-02-03T09:00:00Z",
        ) from None
    wanted = {f"issue#{filters['issue']}"} if filters.get("issue") is not None else set()
    wanted |= {f"pr#{filters['pr']}"} if filters.get("pr") is not None else set()
    rows = []
    for row in journal_rows(gateway, repo, since=start):
        if wanted and not wanted & set(row["targets"]):
            continue
        if start and (ts := parse_time(row["timestamp"])) is not None and ts < start:
            continue
        if filters.get("actor") and row["actor"].get("id") != filters["actor"]:
            continue
        rows.append(row)
    outside, whole_from = outside_report(gateway, repo, filters.get("since"))
    offset = gateway.offset(cursor)
    data: dict[str, Any] = {
        "entries": rows[offset : offset + limit],
        "outside": [row for row in outside if not wanted or row["target"] in wanted],
        "withoutWriter": without_writer(gateway, rows),
        "notCovered": list(NOT_COVERED),
    }
    if whole_from is not None:
        # GitHub's feeds gave their latest items only: writes before this are not compared.
        data["outsideFrom"] = whole_from
    if offset + limit < len(rows):
        data["nextCursor"] = str(offset + limit)
    return success(
        data,
        reasoning=f"{len(data['entries'])} of {len(rows)} gateway writes, "
        f"{len(data['outside'])} outside the gateway",
    )


def without_writer(gateway: Gateway, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The reviews and queue pushes that ``rows`` hold made with a token that is no writer, by
    actor (#4365): ``{actor, reviews, queuePushes, last}``. The rollout retires the shared
    ``cell.token`` once no ``cell@<host>`` actor is left here across three days of fleet runs,
    and requires writers once nothing is."""
    writer_actors = {record.actor for record in writers.store(gateway).list() if record.scope}
    found: dict[str, dict[str, Any]] = {}
    for row in rows:
        command, target = row["command"], str(row.get("target") or "")
        review = command == "review-record"
        push = command == "branch-push" and target.startswith("refs/factory/queue/")
        actor = str(row["actor"].get("id") or "")
        if not (review or push) or not row["success"] or not actor or actor in writer_actors:
            continue
        seen = found.setdefault(actor, {"actor": actor, "reviews": 0, "queuePushes": 0})
        seen["reviews" if review else "queuePushes"] += 1
        seen["last"] = row["timestamp"]
    return sorted(found.values(), key=lambda seen: seen["actor"])


# ── review records (G2) ────────────────────────────────────────────────────


def review_record(
    gateway: Gateway,
    repo: str,
    branch: str,
    head: str,
    lanes: list[dict[str, Any]],
    base: str | None = None,
) -> CommandResult[Any]:
    gateway.repo(repo)
    if base == head:
        raise refuse(
            "VALIDATION_ERROR",
            "A review's base is the commit its diff began at, so it cannot be the head",
            "Pass the reviewed diff's base (the branch's merge-base with main), or leave base out "
            "when the head adds nothing to main (it has nothing to review), then call "
            "review-record again",
        )
    gateway.text(
        **{f"lanes[{i}]": " ".join(str(v) for v in lane.values()) for i, lane in enumerate(lanes)}
    )
    names = [lane_name(lane["lane"]) for lane in lanes]
    if not all(names):  # Blank once trimmed as the review script trims (U+FEFF...).
        raise refuse(
            "VALIDATION_ERROR",
            "A review lane needs a name",
            "Name each lane (self, general, second...), then call review-record again",
        )
    if len(set(names)) != len(names):
        raise refuse(
            "LANE_REPEATED",
            "Each review lane may appear once",
            "Merge the repeated lane's verdicts into one entry, then call review-record again",
        )
    require_writable(gateway.state, repo, branch, head=head)
    prior = gateway.state.get("reviews", {}).get(review_key(repo, head))
    if prior:
        require_writable(gateway.state, repo, prior.get("branch") or "")
    writers.check_review(
        gateway, repo, branch, gateway.state.get("reviews", {}).get(review_key(repo, head))
    )
    passed = all(lane["verdict"] == "pass" for lane in lanes)
    if passed and lane_refusal(lanes) is not None:
        raise refuse(
            "REVIEW_NOT_INDEPENDENT",
            "A self-review alone is not a passing review",
            "Run an independent review lane (review-code) on this head and record it with the "
            "self-review, then call review-record again",
        )
    verdict = "pass" if passed else "fail"
    record: dict[str, Any] = {
        "head": head,
        "branch": branch,
        "verdict": verdict,
        "lanes": lanes,
        "recordedAt": iso(gateway.now()),
    }
    if base is not None:  # The commit the review's diff began at; a record without one is valid.
        record["base"] = base
    token = writers.caller_token()
    if token is not None and writers.writer_scope(token) is not None:
        record["writer"] = writers.writer_of(token)  # The writer bound to this branch (#4365).
    with gateway.state.lock:
        reviews = dict(gateway.state.get("reviews", {}))
        # Recorded again, a review moves to the end: the order breaks ties of one second.
        reviews.pop(review_key(repo, head), None)
        reviews[review_key(repo, head)] = record
        gateway.spend("review-record")
        updates: dict[str, Any] = {"reviews": reviews}
        updates.update(
            service_security_reviews.queued_reconcile_update(gateway, repo, branch, head)
        )
        gateway.state.put_many(updates)
    reconciled = service_security_reviews.reconcile_on_review_record(gateway, repo, branch, head)
    data: dict[str, Any] = {
        "record": {key: record[key] for key in ("head", "verdict", "lanes")}
        | _base(record)
        | _writer(record)
    }
    if reconciled["reconciled"]:
        data["securityChecksReconciled"] = reconciled["reconciled"]
    if reconciled["pending"]:
        data["securityChecksPending"] = reconciled["pending"]
    return success(
        data,
        reasoning=f"Recorded a {verdict} review of {head[:12]}; {REVIEW} is published when "
        "the head is pushed",
    )


def _base(record: dict[str, Any]) -> dict[str, Any]:
    """The record's reviewed base, when it was recorded with one (#4456)."""
    return {"base": record["base"]} if record.get("base") is not None else {}


def _writer(record: dict[str, Any]) -> dict[str, Any]:
    """The writer token that made the record, when a writer made it (#4365)."""
    return {"writer": record["writer"]} if isinstance(record.get("writer"), dict) else {}


def review_get(gateway: Gateway, repo: str, head: str) -> CommandResult[Any]:
    gateway.repo(repo)
    record = gateway.state.get("reviews", {}).get(review_key(repo, head))
    if record is None:
        raise refuse(
            "NOT_FOUND",
            f"No review is recorded for {head} in {repo}",
            "Record the review with review-record for this exact head; a head that moved "
            "after review has none",
        )
    return success(
        {key: record[key] for key in ("head", "verdict", "lanes", "recordedAt")}
        | ({"branch": record["branch"]} if record.get("branch") else {})
        | _base(record)
        | _writer(record),
        reasoning=f"{head[:12]} was reviewed: {record['verdict']}",
    )


# ── events (G3) ────────────────────────────────────────────────────────────


_PULL_EVENT_KINDS = frozenset({"pr-merged", "checks-passed", "checks-failed", "checks-stalled"})
_CHECK_EVENT_KINDS = frozenset({"checks-passed", "checks-failed", "checks-stalled"})


def _target_pr_number(target: str | None) -> int | None:
    if not isinstance(target, str) or not target.startswith("pr#"):
        return None
    suffix = target[3:]
    return int(suffix) if suffix.isdigit() else None


def events(
    gateway: Gateway,
    repo: str,
    kinds: set[str] | None = None,
    *,
    target: str | None = None,
) -> list[dict[str, Any]]:
    """Read-only event discovery for ``repo``, running only the scans needed for ``kinds`` and
    optional ``target`` (e.g. ``pr#45`` so idle PR waits skip unrelated open PR check reads)."""
    found: list[dict[str, Any]] = []
    is_issue_target = isinstance(target, str) and target.startswith("issue#")
    want_pulls = (not is_issue_target) and (kinds is None or bool(kinds & _PULL_EVENT_KINDS))
    want_checks = (not is_issue_target) and (kinds is None or bool(kinds & _CHECK_EVENT_KINDS))
    want_merged = (not is_issue_target) and (kinds is None or "pr-merged" in kinds)
    target_pr = _target_pr_number(target)
    seen_merged: set[int] = set()

    if want_pulls:
        for pull in gateway.scans.cached_pulls(repo):
            number = int(pull["number"])
            if target_pr is not None and number != target_pr:
                continue
            state = gateway.pull_state(pull)
            if state == "merged" and want_merged:
                seen_merged.add(number)
                found.append(
                    {
                        "id": f"pr-merged:{number}",
                        "kind": "pr-merged",
                        "target": f"pr#{number}",
                        "at": pull.get("mergedAt"),
                    }
                )
            elif state == "open" and want_checks:
                check = gateway.required_check(repo, pull)
                if check["state"] in {"passed", "failed", "stalled"}:
                    kind = f"checks-{check['state']}"
                    found.append(
                        {
                            "id": f"{kind}:{number}:{pull['head']}",
                            "kind": kind,
                            "target": f"pr#{number}",
                            "at": iso(gateway.now()),
                            "detail": check,
                        }
                    )
                queue = pull.get("mergeQueue")
                group_head = (
                    str(queue.get("groupHead") or "")
                    if isinstance(queue, dict) and queue.get("queued")
                    else ""
                )
                if group_head and group_head != pull.get("head"):
                    group_check = gateway.required_check(repo, {**pull, "head": group_head})
                    if group_check["state"] in {"passed", "failed", "stalled"}:
                        kind = f"checks-{group_check['state']}"
                        found.append(
                            {
                                "id": f"{kind}:{number}:{group_head}",
                                "kind": kind,
                                "target": f"pr#{number}",
                                "at": iso(gateway.now()),
                                "detail": {**group_check, "head": group_head, "mergeGroup": True},
                            }
                        )
    if want_merged:
        # Watched gateway-queued PRs use conditional REST ETag probes so a merge surfaces
        # immediately without forcing a full GraphQL scan (#3471).
        for number in service_merge.pending_merge_numbers(gateway, repo):
            if (target_pr is not None and number != target_pr) or number in seen_merged:
                continue
            probed = gateway.github.pull_rest(repo, number)
            if probed is not None and probed.get("state") == "merged":
                seen_merged.add(number)
                found.append(
                    {
                        "id": f"pr-merged:{number}",
                        "kind": "pr-merged",
                        "target": f"pr#{number}",
                        "at": probed.get("mergedAt"),
                    }
                )
    if kinds is None or "owner-commented" in kinds:
        for comment in gateway.github.comment_feed(repo):
            if comment.get("by") == gateway.config.owner:
                found.append(
                    {
                        "id": f"owner-commented:{comment.get('id') or comment['at']}",
                        "kind": "owner-commented",
                        "target": comment["target"],
                        "at": comment["at"],
                        "sharedAccount": True,
                    }
                )
    if kinds is None or "outside-write" in kinds:
        for row in outside_writes(gateway, repo, None, include_pulls=not is_issue_target):
            found.append(
                {
                    "id": f"outside-write:{row.get('at')}:{row['target']}:{row['kind']}",
                    "kind": "outside-write",
                    "target": row["target"],
                    "at": row.get("at"),
                    "detail": row,
                }
            )
    if kinds is not None:
        found = [event for event in found if event["kind"] in kinds]
    if target is not None:
        found = [event for event in found if event.get("target") == target]
    return sorted(found, key=lambda event: event.get("at") or "")


def _mark_delivered(gateway: Gateway, consumer: str, ids: set[str]) -> CommandResult[Any] | None:
    """Record ``ids`` as delivered to ``consumer``, or return the refusal under an update's hold.
    Moving a cursor is a write: the stop waits for one in flight, and a held one moves nothing,
    so a reply the stop cuts off never leaves events marked delivered (#5040)."""
    try:
        with gateway.state.maintenance.admit(), gateway.state.lock:
            delivered = dict(gateway.state.get("delivered", {}))
            delivered[consumer] = sorted(set(delivered.get(consumer, [])) | ids)
            gateway.state.put("delivered", delivered)
    except maintenance.Held as held:
        return maintenance.held_result(held.hold)
    return None


async def gateway_wait(
    gateway: Gateway,
    repo: str,
    consumer: str,
    kinds: list[str] | None,
    timeout_ms: int,
    *,
    peek: bool = False,
    ack_ids: list[str] | None = None,
    target: str | None = None,
) -> CommandResult[Any]:
    gateway.repo(repo)
    unknown = sorted(set(kinds or ()) - set(EVENT_KINDS))
    if unknown:
        return error(
            "VALIDATION_ERROR",
            f"Unknown event kinds: {', '.join(unknown)}",
            suggestion=f"Use kinds from: {', '.join(EVENT_KINDS)}",
        )
    if ack_ids:
        refused = _mark_delivered(gateway, consumer, {str(eid) for eid in ack_ids})
        if refused is not None:
            return refused
        if peek:
            return success(
                {"events": [], "acked": len(ack_ids)},
                reasoning=f"Acknowledged {len(ack_ids)} events for {consumer}",
            )
    timeout_ms = min(timeout_ms, gateway.config.wait_max_ms)
    with gateway.state.lock:
        delivered = dict(gateway.state.get("delivered", {}))
        seen = set(delivered.get(consumer, []))
    wanted = set(kinds) if kinds else None

    def fresh() -> list[dict[str, Any]]:
        return [
            event
            for event in events(gateway, repo, wanted, target=target)
            if event["id"] not in seen and (not wanted or event["kind"] in wanted)
        ]

    found = await asyncio.to_thread(fresh)  # GitHub reads block; keep the event loop free.
    if not found and timeout_ms > 0:
        await asyncio.sleep(timeout_ms / 1000)
        gateway.scans.refresh(repo)  # A wait reads GitHub again, past the shared scans.
        found = await asyncio.to_thread(fresh)
    if not found:
        return success({"events": [], "timedOut": True}, reasoning="Nothing new before the timeout")
    if not peek:
        refused = _mark_delivered(gateway, consumer, {e["id"] for e in found})
        if refused is not None:
            return refused
    rows = [
        {key: value for key, value in event.items() if key != "id"} | {"id": event["id"]}
        for event in found
    ]
    return success({"events": rows}, reasoning=f"{len(rows)} new events for {consumer}")
