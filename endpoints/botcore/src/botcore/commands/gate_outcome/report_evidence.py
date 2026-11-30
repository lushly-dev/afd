"""`gate-outcome-report` by class and by decision: the window, what the answer rests on and its
warnings, around report_classes.py's rows."""

from __future__ import annotations

import difflib
from datetime import UTC, datetime, timedelta

from afd import CommandResult, error, success

from botcore.commands.disk.settings import SettingsError
from botcore.commands.gate_outcome.checks import read_known
from botcore.commands.gate_outcome.collect import (
    FRESH,
    MAX_DAYS,
    no_workspace,
    record_unavailable,
    share,
    workspace_repo,
)
from botcore.commands.gate_outcome.collect_evidence import spans_of
from botcore.commands.gate_outcome.decisions import read_decisions
from botcore.commands.gate_outcome.evidence_read import read_evidence, seen_checks
from botcore.commands.gate_outcome.record import (
    Record,
    load_record,
    parse_time,
    repo_folder,
    state_dir,
)
from botcore.commands.gate_outcome.report_areas import known_areas, main_coverage, unknown_area
from botcore.commands.gate_outcome.report_checks import close_checks, observed_jobs
from botcore.commands.gate_outcome.report_classes import NOT_SEEN, Scope, by_class, by_decision
from botcore.commands.gate_outcome.units import REPOSITORY
from botcore.commands.skill_usage.collect import settings_refused
from botcore.commands.skill_usage.store import InvalidMachine, local

STALE_AFTER = timedelta(hours=26)


class Window:
    def __init__(self, first, last, since: datetime, until: datetime) -> None:  # noqa: ANN001
        self.first, self.last, self.since, self.until = first, last, since, until


def held_in(record: Record, source: str, since: datetime, until: datetime) -> int:
    """How many of a source's lines fall in the window: reviews by when they merged, verify
    runs by when they started."""
    lines, key = (record.reviews, "merged") if source == "reviews" else (record.verifies, "started")
    return sum(
        (moment := parse_time(line[key])) is not None and since <= moment < until
        for line in lines.values()
    )


def source_status(record: Record, source: str, since: datetime, until: datetime,
                  now: datetime) -> str:  # fmt: skip
    """`read` when one machine's spans of a source cover the window up to now (the last hour
    aside), `absent` when none reaches it and the record holds nothing of it in the window,
    else `partly`."""
    end = min(until, now)
    held = held_in(record, source, since, until) > 0
    spans = [span for state in record.states.values() for span in spans_of(state.get(source))]
    merged: list[list[datetime]] = []
    for begun, ended in sorted(spans):
        if merged and begun <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], ended)
        else:
            merged.append([begun, ended])
    for begun, ended in merged:
        if begun <= since and ended >= min(end, now - FRESH):
            return "read"
    if not any(begun < end and ended > since for begun, ended in merged) and not held:
        return "absent"
    return "partly"


def _make_window(days: int, ending_days_ago: int, now: datetime) -> Window:
    last = now.date() - timedelta(days=ending_days_ago)
    first = last - timedelta(days=days - 1)
    since = datetime(first.year, first.month, first.day, tzinfo=UTC)
    return Window(first, last, since, since + timedelta(days=days))


def _build_evidence_window(  # noqa: C901, PLR0912, PLR0913, PLR0915 - one window
    record: Record,
    decisions,  # noqa: ANN001
    units,  # noqa: ANN001
    known,  # noqa: ANN001
    evidence,  # noqa: ANN001
    repo: str,
    by: str,
    filters: dict,
    area: str | None,
    check: str | None,
    days: int,
    ending_days_ago: int,
    window: Window,
    limit: int,
    now: datetime,
    root=None,  # noqa: ANN001
    include_undecided: bool = True,
) -> tuple[dict, str]:
    first, last, since = window.first, window.last, window.since
    statuses = {
        "reviews": source_status(record, "reviews", since, window.until, now),
        "runs": source_status(record, "runs", since, window.until, now),
        "main": main_coverage(record, since, window.until, now).status,
    }
    warnings: list[str] = list(evidence.warnings)
    data: dict = {
        "repository": repo,
        "window": {
            "days": days,
            "ending_days_ago": ending_days_ago,
            "first_day": first.isoformat(),
            "last_day": last.isoformat(),
            "since": since.isoformat(),
            "until": window.until.isoformat(),
        },  # fmt: skip
    }
    if by == "class":
        scope = Scope(filters.get("finding_class"), area, check, filters.get("decision"),
                      filters.get("pull_request"))  # fmt: skip
        reasoning = by_class(data, record, evidence, scope, window, limit, now, repo,
                             statuses["main"] == "read")  # fmt: skip
    else:
        reasoning = by_decision(
            data, record, evidence, decisions, units, area, check,
            filters.get("due"), limit, now, root=root, known=known, window=window,
            include_undecided=include_undecided,
        )  # fmt: skip
    merged = [
        line for line in sorted(record.reviews.values(), key=lambda line: line["pr"])
        if (moment := parse_time(line["merged"])) is not None and since <= moment < window.until
    ]  # fmt: skip
    edited = [line["pr"] for line in merged if line["edited"]]
    unreadable = [line for line in merged if line["status"] == "unreadable"]
    closed = [
        f for f in evidence.findings
        if f.bucket == "deferred" and (issue := record.issues.get(f"issue:{f.state.get('issue')}"))
        and issue["state"] == "closed"
    ]  # fmt: skip
    cited = [
        f for f in evidence.findings
        if f.proof_run and f.merged is not None and since <= f.merged < window.until
    ]  # fmt: skip
    recorded = sum(f.proof_run == "recorded" for f in cited)
    fixes = evidence.fixes
    data["coverage"] = {
        "population": "merged pull requests; a finding on a change that was abandoned is in "
        "no count",
        "sources": statuses,
        "pull_requests_merged": len(merged),
        "reviewed": sum(line["status"] == "reviewed" for line in merged),
        "unreviewed": sum(line["status"] == "unreviewed" for line in merged),
        "unreadable": sum(line["status"] == "unreadable" for line in merged),
        "edited_after_merge": edited[:limit],
        "proofs": {
            "cited": len(cited),
            "recorded": recorded,
            "claimed": len(cited) - recorded,
            "recorded_share": share(recorded, len(cited)) if cited else None,
        },  # fmt: skip
        "verify_runs": held_in(record, "runs", since, window.until),
        "found_by_absent": sum(
            not fix.line["found_by"] and not fix.line["found_by_unread"] for fix in fixes
        ),
        "fix_commits": len(fixes),
        "decisions": {
            "ref": decisions.ref,
            "read": len(decisions.entries),
            "left_out": len(decisions.skipped),
        },  # fmt: skip
        "deferred_closed": len(closed),
        "deferred_closed_by_a_fix": sum(f.escape is not None for f in closed),
        "not_seen": list(NOT_SEEN),
    }
    if len(edited) > limit:
        data["more"]["edited_after_merge"] = len(edited) - limit
    for name, status in statuses.items():
        if status != "read":
            reach = min((now.date() - first).days + 1, MAX_DAYS)
            warnings.append(
                f"{name} is {status} for {first} to {last}: run gate-outcome-collect with "
                f"sources: [{name}] and since_days {reach}"
            )
    if unreadable:
        named = ", ".join(f"#{line['pr']} ({line['why']})" for line in unreadable[:limit])
        warnings.append(
            f"{len(unreadable)} merged pull requests have a Review section whose block does not "
            f"parse, so their findings are in no count: {named}"
            + (f" and {len(unreadable) - limit} more" if len(unreadable) > limit else "")
        )
    if edited:
        warnings.append(
            f"{len(edited)} findings blocks were edited after the merge; the block first read is "
            f"kept: {', '.join(f'#{pr}' for pr in edited[:limit])}"
            + (f" and {len(edited) - limit} more" if len(edited) > limit else "")
        )
    if closed and len(closed) > sum(f.escape is not None for f in closed):
        warnings.append(
            "Deferred findings whose issue closed with no fix commit in the window closing it "
            "count as no escape: coverage.deferred_closed says how many closed"
        )
    for skipped in decisions.skipped[:limit]:
        warnings.append(f"A decision file was left out: {skipped}")
    if len(decisions.skipped) > limit:
        warnings.append(f"{len(decisions.skipped) - limit} more decision files were left out")
    if decisions.error:
        warnings.append(f"No decision file was read: {decisions.error}")
    if known.error:
        warnings.append(f"The checks known could not be read: {known.error}")
    for machine, state in sorted(record.states.items()):
        entry: dict = state["reviews"] if isinstance(state.get("reviews"), dict) else {}
        moment = parse_time(entry.get("at"))
        if entry and (moment is None or now - moment > STALE_AFTER):
            warnings.append(
                f"{machine} last collected reviews {entry.get('at') or 'never'}: run "
                "gate-outcome-collect with sources: [reviews] for current numbers"
            )
    if record.missing:
        warnings.append(f"{record.missing}, so only this machine's record was read")
    for machine in record.partial:
        warnings.append(
            f"{machine}'s copy in the shared folder is not whole and was not read: a sync may "
            "be part way through"
        )
    for machine, lines in sorted(record.unreadable.items()):
        warnings.append(f"{lines} lines of {machine}'s record could not be read and were skipped")
    data["machines"] = {
        machine: {
            "collected_at": state.get("collected_at"),
            **{
                source: state[source].get("status")
                for source in ("ci", "main", "reviews", "runs")
                if isinstance(state.get(source), dict)
            },
        }
        for machine, state in sorted(record.states.items())
    }
    data["warnings"] = warnings[:limit]
    if len(warnings) > limit:
        data["more"]["warnings"] = len(warnings) - limit
    return data, reasoning


def evidence_report(  # noqa: PLR0912, PLR0913 - one report
    days: int,
    ending_days_ago: int,
    by: str,
    filters: dict,
    limit: int,
    now: datetime,
    compare_ending_days_ago: int | None = None,
) -> CommandResult[dict]:
    found = workspace_repo()
    if found is None:
        return no_workspace()
    root, repo = found
    base = state_dir()
    try:
        here = local()
        record = load_record(base, repo, here)
    except (SettingsError, InvalidMachine) as exc:
        return settings_refused(exc)
    except OSError as exc:
        return record_unavailable(repo_folder(base, repo), exc)
    known = read_known(root)
    decisions = read_decisions(root)
    areas, units = known_areas(root, record)
    area = filters.get("area")
    window = _make_window(days, ending_days_ago, now)
    seen = observed_jobs(record)
    evidence = read_evidence(record, decisions, units, known, window.since, window.until, seen)
    before_window = (
        _make_window(days, compare_ending_days_ago, now)
        if compare_ending_days_ago is not None
        else None
    )
    before_evidence = (
        read_evidence(
            record, decisions, units, known, before_window.since, before_window.until, seen
        )
        if before_window is not None
        else None
    )
    areas |= {finding.area for finding in evidence.findings} | {REPOSITORY}
    if before_evidence is not None:
        areas |= {finding.area for finding in before_evidence.findings}
    if area is not None:
        area = area.rstrip("/")
        if area not in areas:
            refusal = unknown_area(area, areas)
            return error("INVALID_INPUT", refusal["message"], suggestion=refusal["suggestion"])
    check = filters.get("check")
    if check is not None:
        ids = set(known.ids(seen)) | set(known.local) | seen_checks(evidence, decisions)
        if before_evidence is not None:
            ids |= seen_checks(before_evidence, decisions)
        if check not in ids:
            close = close_checks(check, ids) or difflib.get_close_matches(check, ids, n=5)
            return error(
                "INVALID_INPUT",
                f"No check '{check}' is known or named by a finding or decision",
                suggestion=(f"Closest: {'; '.join(close)}. " if close else "")
                + f"{len(ids)} checks are known or named; pass one as its id is written, "
                "<workflow file> / <job> / <step>, a local step as local / <name>, or a "
                "command or test file a finding added",
            )
    if record.empty and not decisions.entries:
        return error(
            "NOT_COLLECTED",
            f"No machine's gate outcome record holds {repo} yet",
            suggestion="Run gate-outcome-collect from this checkout first: sources: [reviews] "
            "reads merged pull requests' findings and this machine's proofs, [runs] its pnpm "
            "verify runs and [main] the fix commits and the escapes they close",
        )
    data, reasoning = _build_evidence_window(
        record, decisions, units, known, evidence, repo, by, filters, area, check, days,
        ending_days_ago, window, limit, now, root=root,
    )  # fmt: skip
    if (
        compare_ending_days_ago is not None
        and before_window is not None
        and before_evidence is not None
    ):
        from botcore.commands.gate_outcome.report_compare import attach_compare

        before_data, _ = _build_evidence_window(
            record, decisions, units, known, before_evidence, repo, by, filters, area, check, days,
            compare_ending_days_ago, before_window, limit, now, root=root, include_undecided=False,
        )  # fmt: skip
        attach_compare(
            data,
            before_data,
            window,
            before_window,
            root,
            repo,
            here,
            warnings_limit=limit,
            decision_compare=by == "decision",
        )
        reasoning = f"{reasoning}; compared with {before_window.first} to {before_window.last}"
    return success(data, reasoning=reasoning)
