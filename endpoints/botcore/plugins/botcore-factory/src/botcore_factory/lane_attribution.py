"""The entry a failed merge-queue final names (lushly-dev/afd#4362).

When GitHub's queue removes the lane's entry because a check failed on the commit it built for
it, the failure may be another queued pull request's: a session's PR queued ahead of it is in
that commit too. A repository that sets ``attribution`` in its adapter says whose it was, by its
own rules: the lane runs the command from its ``review`` slot, a clean checkout of the base,
with ``--report <report.json> --logs <dir> --entries <entries.json>`` appended, and reads a
verdict from its standard output. The flags and the verdict are those of lushly's
``scripts/merge-lane-attribution.mjs``; the report is the lane's own (that script reads lushly's
own final report), so a repository writes its hook for these inputs:

- ``report.json``: ``{repository, pr, group, check, runs}``: the lane's PR, the commit the queue
  built for it, the required check, and each run that failed on that commit as ``{id, name,
  url, conclusion, jobs}``, each job ``{id, name, conclusion, steps}`` with its failed steps.
- ``--logs``: each failed job's log as ``<job id>.log``, within ``LOG_LIMIT`` bytes together.
- ``entries.json``: ``[{pr, position, head, files, diff, unread?}]``: the lane's PR and the PRs
  ahead of it in that group, as the lane read the queue while its entry waited there
  (``mergeQueue.ahead``, kept for the commit it was read for, ``aheadFor``). ``unread`` marks
  an entry whose change could not be read (its ``files`` and ``diff`` are empty).

The verdict: ``{action: "dequeue" | "none", culprit, matched, evidence}``. ``culprit`` is a PR
number; ``matched`` is a list of PR numbers or of ``{pr, evidence}``; ``evidence`` (top level, or
the culprit's own under ``matched``) is a list of strings or of objects with a ``line``.

What the lane does with it:

- The culprit is the lane's own PR: it is ejected as ``ci-failed``, as without the hook, and
  the detail quotes the evidence.
- Another PR among the entries it was given: one still queued at the head it was judged at is
  taken out through the gateway's ``pr-dequeue`` (bound to that head) and told why in a
  comment, and the
  lane's entry goes back to ``merging``, from which it is queued again once its required check
  reads green on its head (the owner's decision on #4362): its validation still holds. That
  happens once per entry (``attributionRequeued``); a second final that names another PR ejects
  it as ``merge-failed``, which does not count toward ``cells.maxEjections``. One dequeue is
  made until an entry lands (``lane.attributionDequeuedAt``); past that the culprit is named
  only. The write is made only while this machine is the lane host.
- ``none``, a culprit the lane did not hand the hook, a hook that fails, times out or prints a
  verdict of another shape, a final whose snapshot or logs the lane could not read: the entry
  is ejected as ``ci-failed`` as before.

A restart between the dequeue and the step's end runs the hook again on the same saved
snapshot: the culprit is no longer queued, so nothing is taken out twice, and the entry is
queued again; only the comment can be lost.

Each run of the hook is a ``queue-attribution`` record (``records.py``): ``outcome`` ``named``
with the culprit and the evidence, the measure of the hook's accuracy, or ``none`` with why.
It is a record, not an event, so it wakes no foreman; the ejection that may follow does.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from botcore_factory.lane_base import REVIEW_SLOT, LaneTrouble, first_lines
from botcore_factory.world import LANE_HOST_VARIABLE, PrChange, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane_merge import Merging

#: The failed jobs' logs handed to the hook, in bytes together; a log past it is cut.
LOG_LIMIT = 32 * 1024 * 1024
#: One entry's diff handed to the hook, in bytes; the entries' diffs together.
DIFF_LIMIT = 1024 * 1024
DIFFS_LIMIT = 8 * 1024 * 1024
#: How much of the hook's evidence a detail, a comment or a record quotes, and how long a line.
EVIDENCE_LINES = 3
LINE_LIMIT = 300
MATCHED_LIMIT = 20
_SPACE = re.compile(r"\s+")


@dataclass(frozen=True)
class Verdict:
    """What the hook said. ``culprit`` is None for ``none``; ``why`` says why nothing was
    named when the lane could not ask or read the answer."""

    culprit: int | None
    evidence: tuple[str, ...] = ()
    matched: tuple[int, ...] = ()
    why: str = ""


def snapshot_ahead(step: Merging, waiting: dict[str, Any], pr: int, group: str) -> None:
    """Keep which PRs are ahead of the lane's entry in the group GitHub built for it, read once
    per group while the entry waits: the hook is handed these, never a read made after the
    removal (which no longer shows what the group held). The entry's own position comes from
    the same read, so entries landing between two reads cannot shift a PR behind it into the
    snapshot. A failed read, or one that does not show the entry, is tried next step."""
    if not step.config.attribution or not group or waiting.get("aheadFor") == group:
        return
    try:
        queued = step.world.github.queue_entries(step.config.base_branch)
    except WorldError as exc:
        step.actions.append(f"could not read the merge queue for attribution: {exc}")
        return
    position = next((q.position for q in queued if q.pr == pr), None)
    if not isinstance(position, int):
        step.actions.append(f"PR {pr} is not in the merge queue as read for attribution")
        return
    waiting["ahead"] = [
        {"pr": q.pr, "head": q.head, "position": q.position}
        for q in queued
        if q.pr != pr and isinstance(q.position, int) and q.position < position
    ]
    waiting["aheadPosition"] = position  # The entry's own, from the same read.
    waiting["aheadFor"] = group


def attribute(step: Merging, entry: dict[str, Any], group: str, detail: str) -> bool:
    """Run the hook on a failed final and act on its answer. True when the entry was dealt with
    (queued again, or ejected as ``merge-failed`` or ``ci-failed`` with the evidence); False
    when the caller ejects it as ``ci-failed`` as it would have without the hook."""
    command = step.config.attribution
    if not command or not group:
        return False
    pr = int(entry["pr"])
    waiting = entry.get("mergeQueue") or {}
    ahead = [row for row in waiting.get("ahead") or [] if isinstance(row, dict)]
    base = {"branch": entry["branch"], "attempt": entry["attempt"], "pr": pr, "group": group}
    if waiting.get("aheadFor") != group:
        verdict = Verdict(None, why=f"the lane never read the queue while it held {group}")
    else:
        verdict = _ask(step, entry, group, list(command), ahead)
    judged = {pr, *(int(row["pr"]) for row in ahead)}
    if verdict.culprit is not None and verdict.culprit not in judged:
        verdict = Verdict(None, why=f"the hook named PR {verdict.culprit}, which it was not given")
    if verdict.culprit is None:
        step.record(
            "queue-attribution",
            **base,
            outcome="none",
            detail=verdict.why or "the attribution hook named no queued pull request",
        )
        return False
    named_fields = {
        "outcome": "named",
        "culprit": verdict.culprit,
        "evidence": list(verdict.evidence),
        "matched": list(verdict.matched),
    }
    if verdict.culprit == pr:
        step.record("queue-attribution", **base, **named_fields)
        quoted = "; ".join(verdict.evidence)
        evidence = f": {quoted}" if quoted else ""
        step.eject(entry, "ci-failed", f"{detail}. The attribution hook names this PR{evidence}")
        return True
    head = next((str(row.get("head") or "") for row in ahead if row["pr"] == verdict.culprit), "")
    dequeued = _dequeue(step, verdict, group, head)
    step.record("queue-attribution", **base, **named_fields, dequeued=dequeued)
    named = f"PR {verdict.culprit}" + (" (taken out of the queue)" if dequeued else "")
    if entry.get("attributionRequeued"):
        step.eject(
            entry,
            "merge-failed",
            f"{detail}. The attribution hook names {named}, not PR {pr}, but PR {pr} was "
            "queued again once already after a final another PR broke",
        )
        return True
    entry["attributionRequeued"] = True
    entry["state"] = "merging"
    entry["checkSince"] = step.at
    entry.pop("mergeQueue", None)
    step.actions.append(
        f"queue final for PR {pr} broken by {named}: {entry['branch']} is queued again"
    )
    return True


def _ask(
    step: Merging,
    entry: dict[str, Any],
    group: str,
    command: list[str],
    ahead: list[dict[str, Any]],
) -> Verdict:
    """Gather the inputs, run the hook, read its answer."""
    github = step.world.github
    pr = int(entry["pr"])
    try:
        runs = github.failed_runs(group)
    except WorldError as exc:
        return Verdict(None, why=f"reading the runs that failed on {group} failed: {exc}")
    own = {
        "pr": pr,
        "position": (entry.get("mergeQueue") or {}).get("aheadPosition"),
        "head": str(entry.get("pushedHead") or ""),
    }
    budget = [DIFFS_LIMIT]
    entries = [_entry(step, row, budget) for row in [*ahead, own]]
    entries.sort(key=lambda row: (row["position"] is None, row["position"] or 0))
    report: dict[str, Any] = {
        "repository": github.repository(),
        "pr": pr,
        "group": group,
        "check": step.config.required_check,
        "runs": runs,
    }
    try:
        checkout = step.world.git.prepare_slot(REVIEW_SLOT, "", step.base_head())
    except WorldError as exc:
        raise LaneTrouble(
            f"Preparing the review slot for the attribution hook failed: {exc}"
        ) from exc
    node = step.base_node_path(checkout, f"attributing the queue final of PR {pr}")
    timeout = step.config.attribution_timeout_minutes * 60
    with tempfile.TemporaryDirectory(prefix="factory-attribution-") as folder:
        report_path = os.path.join(folder, "report.json")
        entries_path = os.path.join(folder, "entries.json")
        logs = os.path.join(folder, "logs")
        os.mkdir(logs)
        missing, cut = _write_logs(step, runs, logs)
        if missing:
            return Verdict(None, why=f"the logs of job(s) {', '.join(missing)} could not be read")
        if cut:
            report["truncatedLogs"] = cut  # Cut short or left out for the logs' budget.
        _write(report_path, report)
        _write(entries_path, entries)
        argv = [*command, "--report", report_path, "--logs", logs, "--entries", entries_path]
        try:
            done = step.world.processes.run(
                argv, cwd=checkout, timeout=timeout, label="attribution", path=node
            )
        except WorldError as exc:
            return Verdict(None, why=f"the attribution hook could not run: {exc}")
    if done.returncode != 0:
        line = (first_lines(done.stderr + "\n" + done.stdout) or ["no output"])[0]
        return Verdict(None, why=f"the attribution hook exited {done.returncode}: {clean(line)}")
    return parse(done.stdout)


def _entry(step: Merging, row: dict[str, Any], budget: list[int]) -> dict[str, Any]:
    """One entry for ``entries.json``: its change, within the diffs' budget; a change that
    cannot be read is marked ``unread`` rather than failing the whole run, and a diff cut for
    the budget is marked ``truncated``."""
    number = int(row["pr"])
    found: dict[str, Any] = {
        "pr": number,
        "position": row.get("position"),
        "head": str(row.get("head") or ""),
    }
    try:
        change = step.world.github.pr_change(number)
    except WorldError:
        change, found["unread"] = PrChange(), True
    whole = change.diff.encode("utf-8")
    diff = whole[: min(DIFF_LIMIT, max(budget[0], 0))]
    budget[0] -= len(diff)
    if len(diff) < len(whole):
        found["truncated"] = True
    found["files"] = list(change.files)
    found["diff"] = diff.decode("utf-8", "ignore")
    return found


def clean(text: str) -> str:
    """A line from CI or the hook made safe to quote: one line, no backticks, capped."""
    line = _SPACE.sub(" ", text.replace("`", "'")).strip()
    return line if len(line) <= LINE_LIMIT else line[: LINE_LIMIT - 1] + "…"


def _lines(items: Any) -> tuple[str, ...] | None:
    """Evidence as lines: strings, or objects with a ``line``. None when it has another shape."""
    if items is None:
        return ()
    if not isinstance(items, list):
        return None
    lines = []
    for item in items:
        line = item.get("line") if isinstance(item, dict) else item
        if not isinstance(line, str):
            return None
        if line.strip():
            lines.append(clean(line))
    return tuple(lines[:EVIDENCE_LINES])


def parse(output: str) -> Verdict:
    """The hook's verdict, or ``none`` with why when it has another shape."""
    try:
        data = json.loads(output)
    except ValueError:
        return Verdict(None, why="the attribution hook printed no JSON verdict")
    if not isinstance(data, dict):
        return Verdict(None, why="the attribution hook's verdict is not an object")
    raw_matched = data.get("matched") or []
    if not isinstance(raw_matched, list):
        return Verdict(None, why="the attribution hook's matched is not a list")
    matched: list[int] = []
    own_evidence: dict[int, Any] = {}
    for item in raw_matched:
        number = item.get("pr") if isinstance(item, dict) else item
        if isinstance(number, bool) or not isinstance(number, int):
            return Verdict(None, why="the attribution hook's matched names no PR number")
        matched.append(number)
        if isinstance(item, dict):
            own_evidence[number] = item.get("evidence")
    if data.get("action") != "dequeue":
        return Verdict(None, why="the attribution hook named no culprit")
    culprit = data.get("culprit")
    if isinstance(culprit, dict):
        culprit = culprit.get("pr")
    if isinstance(culprit, bool) or not isinstance(culprit, int):
        return Verdict(None, why="the attribution hook's culprit is no PR number")
    evidence = _lines(own_evidence.get(culprit, data.get("evidence")))
    if evidence is None:
        return Verdict(None, why="the attribution hook's evidence is not a list of lines")
    return Verdict(culprit, evidence, tuple(matched[:MATCHED_LIMIT]))


def _dequeue(step: Merging, verdict: Verdict, group: str, head: str) -> bool:
    """Take the culprit out of the queue and tell it why, when it is still queued at the head it
    was judged at, no other dequeue waits on a landing, and this machine is the lane host. True
    when GitHub took it out."""
    culprit = int(verdict.culprit or 0)
    github = step.world.github
    lane = step.lane
    if lane.get("attributionDequeuedAt"):
        return False  # One dequeue until an entry lands again.
    try:
        found = next(
            (q for q in github.queue_entries(step.config.base_branch) if q.pr == culprit), None
        )
    except WorldError as exc:
        step.actions.append(f"could not read the queue before taking out PR {culprit}: {exc}")
        return False
    if found is None:
        return False  # Gone already: merged, removed or never queued.
    if head and found.head != head:
        step.actions.append(
            f"PR {culprit} is queued at {found.head}, not at {head}, the head that was judged: "
            "it is not taken out"
        )
        return False
    host = github.get_variable(LANE_HOST_VARIABLE)
    if host not in step.world.machine.names():
        lane["stopRequested"] = "not-host"
        raise LaneTrouble(f"The lane host is {host}, not {step.world.machine.alias()}: no dequeue")
    try:
        dequeued = github.dequeue_pr(culprit, found.head)
    except WorldError as exc:
        step.actions.append(f"could not take PR {culprit} out of the merge queue: {exc}")
        return False
    if not dequeued:
        return False  # GitHub found it already out.
    lane["attributionDequeuedAt"] = step.at
    evidence = "\n".join(verdict.evidence)
    body = (
        f"The factory lane took this pull request out of the merge queue: the final it ran on "
        f"{group} failed, and the repository's attribution hook traces the failure to this "
        "pull request's own change."
        + (f"\n\n```text\n{evidence}\n```" if evidence else "")
        + "\n\nFix what it names on this branch, then queue it again."
    )
    try:
        github.comment_pr(culprit, body)
    except WorldError as exc:
        step.actions.append(f"could not comment on PR {culprit}: {exc}")
    return True


def _write(path: str, data: Any) -> None:
    with open(path, "w", encoding="utf-8") as file:
        json.dump(data, file, indent=2)


def _write_logs(
    step: Merging, runs: list[dict[str, Any]], folder: str
) -> tuple[list[str], list[int]]:
    """Each failed job's log into ``folder``, within ``LOG_LIMIT`` together, cut on a character
    boundary. The jobs whose logs could not be read (the hook is not asked without them), and
    those cut short or left out for the budget (the report names them)."""
    left, missing, cut = LOG_LIMIT, [], []
    for run in runs:
        for job in run.get("jobs") or []:
            job_id = job.get("id")
            if not isinstance(job_id, int):
                continue
            if left <= 0:
                cut.append(job_id)
                continue
            try:
                text = step.world.github.job_log(job_id)
            except WorldError:
                missing.append(str(job_id))
                continue
            whole = text.encode("utf-8")
            data = whole[:left].decode("utf-8", "ignore").encode("utf-8")
            if len(data) < len(whole):
                cut.append(job_id)
            left -= len(data)
            with open(os.path.join(folder, f"{job_id}.log"), "wb") as file:
                file.write(data)
    return missing, cut
