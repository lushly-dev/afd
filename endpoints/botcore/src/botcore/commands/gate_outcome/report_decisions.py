"""Post-decision outcome tracking and undecided workflow-change detection for
`gate-outcome-report --by decision` (Phase 4B, lushly-dev/afd#3491).

Evaluates each format-2 workflow/check decision against collected runs:
- `moved-to-daily`: detects `contradicted` on any scheduled run failure that does not pass on
  another attempt at the same commit (`scheduled_failures`, `contradicted_by`), and estimates
  `since` savings on pull-request / merge-group runs.
- `trigger-narrowed` (and `retired`): computes `since` (`runs_skipped`, `minutes`) from collected
  head paths and `failures_elsewhere` on skipped pull-request / merge-group changes.
- `undecided`: scans `--first-parent` commits on the default branch in the report window for
  workflow narrowings (removed workflow/event/schedule, narrowed path/branch/types filter, or
  added/narrowed event `if:` condition) without a covering narrowing gate decision entry. An
  archived feature's dropped `docs/features/active/<name>/scenarios/**` glob is no narrowing when
  git proves its move (`archive_moves`, as `scripts/gate-decisions-base.mjs` does, #5423).
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import yaml

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.gate_outcome.archive_moves import (
    ARCHIVE_MOVE_EVENTS,
    MoveProof,
    archived_move_proofs,
)
from botcore.commands.gate_outcome.checks import (
    WORKFLOWS,
    Known,
    default_ref,
    path_matches,
)
from botcore.commands.gate_outcome.collect import NOT_RUN
from botcore.commands.gate_outcome.decisions import (
    FOLDER as DECISIONS_FOLDER,
)
from botcore.commands.gate_outcome.decisions import (
    NARROWING_KINDS,
    Decisions,
    Entry,
)
from botcore.commands.gate_outcome.record import Record, parse_time
from botcore.commands.gate_outcome.replay import (
    JobMatcher,
    WorkflowTrigger,
    _effective_job_events,
    _job_failed_in_attempt,
    _job_ran_in_attempt,
    _resolve_job,
    _run_job_places,
    _run_seconds,
    merge_group_gated_ran,
    parse_workflow_trigger,
)
from botcore.commands.gate_outcome.report import (
    EVENTS,
    _file,
    by_run,
    verdict_workflows,
)
from botcore.commands.gate_outcome.report_checks import outcomes
from botcore.commands.gate_outcome.workflow_expr import (
    EVENT_REF,
    is_event_widening_or_same,
    normalize_expr,
)

_GIT_SECONDS = 30.0
_FAILED_CONCLUSIONS = frozenset({"failure", "timed_out", "startup_failure"})
_PATH_EVENTS = frozenset({"pull_request", "merge_group"})
_DEFAULT_TYPES: dict[str, tuple[str, ...]] = {
    "pull_request": ("opened", "synchronize", "reopened"),
    "merge_group": ("checks_requested",),
}


@dataclass(frozen=True)
class _ParsedFilter:
    paths: list[str] | None = None
    paths_ignore: list[str] | None = None
    branches: list[str] | None = None
    branches_ignore: list[str] | None = None
    types: list[str] | None = None


@dataclass(frozen=True)
class _ParsedStep:
    key: str
    label: str
    cmd: str | None
    cond: str | None


@dataclass(frozen=True)
class _ParsedWorkflow:
    events: frozenset[str]
    schedules: tuple[str, ...]
    filters: dict[str, _ParsedFilter]
    jobs: dict[str, tuple[str, str | None, list[_ParsedStep]]]


def _str_list(value: object) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, list):
        return [str(v) for v in value]
    if isinstance(value, (str, int, float, bool)):
        return [str(value)]
    return None


def _norm_if(value: object) -> str | None:
    if value is None:
        return None
    return normalize_expr(str(value).replace("\r\n", "\n"))


def _parse_workflow_full(text: str | None) -> _ParsedWorkflow | None:  # noqa: C901, PLR0912
    if text is None:
        return None
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(doc, dict):
        return None
    raw_on = doc.get("on", doc.get(True))
    events: set[str] = set()
    schedules: list[str] = []
    filters: dict[str, _ParsedFilter] = {}
    if isinstance(raw_on, str):
        events.add(raw_on)
    elif isinstance(raw_on, list):
        events.update(str(v) for v in raw_on)
    elif isinstance(raw_on, dict):
        for ev, cfg in raw_on.items():
            ev_name = str(ev)
            events.add(ev_name)
            if ev_name == "schedule" and isinstance(cfg, list):
                for item in cfg:
                    if isinstance(item, dict) and isinstance(item.get("cron"), str):
                        cron = item["cron"].strip()
                        if cron:
                            schedules.append(cron)
            elif ev_name in ("pull_request", "push", "merge_group"):
                if isinstance(cfg, dict):
                    filters[ev_name] = _ParsedFilter(
                        paths=_str_list(cfg.get("paths")),
                        paths_ignore=_str_list(cfg.get("paths-ignore")),
                        branches=_str_list(cfg.get("branches")),
                        branches_ignore=_str_list(cfg.get("branches-ignore")),
                        types=_str_list(cfg.get("types")),
                    )
                else:
                    filters[ev_name] = _ParsedFilter()
    for ev_name in ("pull_request", "push", "merge_group"):
        if ev_name in events and ev_name not in filters:
            filters[ev_name] = _ParsedFilter()
    jobs: dict[str, tuple[str, str | None, list[_ParsedStep]]] = {}
    raw_jobs = doc.get("jobs")
    if isinstance(raw_jobs, dict):
        for jid, spec in raw_jobs.items():
            if not isinstance(spec, dict):
                continue
            name = (
                spec["name"].strip()
                if isinstance(spec.get("name"), str) and spec["name"].strip()
                else str(jid)
            )
            steps: list[_ParsedStep] = []
            for idx, st in enumerate(spec.get("steps") or []):
                if not isinstance(st, dict):
                    continue
                raw_name = (
                    st["name"].strip()
                    if isinstance(st.get("name"), str) and st["name"].strip()
                    else None
                )
                raw_run = st["run"] if isinstance(st.get("run"), str) and st["run"] else None
                raw_uses = st["uses"] if isinstance(st.get("uses"), str) and st["uses"] else None
                skey = raw_name or raw_run or raw_uses or str(idx)
                cmd_first = raw_run.splitlines()[0].strip() if raw_run else None
                slabel = raw_name or cmd_first or raw_uses or f"step-{idx}"
                steps.append(_ParsedStep(skey, slabel, cmd_first, _norm_if(st.get("if"))))
            jobs[str(jid)] = (name, _norm_if(spec.get("if")), steps)
    return _ParsedWorkflow(frozenset(events), tuple(schedules), filters, jobs)


def _pattern_subsumes(broader: str, narrower: str) -> bool:
    if broader == narrower or broader in ("**", "**/*"):
        return True
    if not re.search(r"[*?]", narrower):
        return path_matches(narrower, [broader])
    if broader.endswith("/**"):
        prefix = broader[:-3]
        if not re.search(r"[*?]", prefix) and (
            narrower == prefix or narrower.startswith(f"{prefix}/")
        ):
            return True
    return False


def _describe_path_narrowing(
    before: list[str] | None, after: list[str] | None, label: str
) -> str | None:
    if before is None and after is None:
        return None
    if before is None and after is not None:
        return f"added {label} filter"
    if before is not None and after is None:
        return None
    assert before is not None and after is not None
    if before == after:
        return None
    before_pos = [p for p in before if not p.startswith("!")]
    before_neg = [p[1:] for p in before if p.startswith("!")]
    after_neg = [p[1:] for p in after if p.startswith("!")]
    for neg in after_neg:
        if not any(_pattern_subsumes(old, neg) for old in before_neg):
            return f'narrowed {label} by adding negation "!{neg}"'
    for pos in before_pos:
        cover_idx = -1
        for i in range(len(after) - 1, -1, -1):
            if not after[i].startswith("!") and _pattern_subsumes(after[i], pos):
                cover_idx = i
                break
        if cover_idx < 0:
            return f'narrowed {label} by removing "{pos}"'
        before_idx = len(before) - 1 - before[::-1].index(pos)
        before_neg_after = [p[1:] for p in before[before_idx + 1 :] if p.startswith("!")]
        after_neg_after = [p[1:] for p in after[cover_idx + 1 :] if p.startswith("!")]
        for neg in after_neg_after:
            if not any(_pattern_subsumes(old, neg) for old in before_neg_after):
                return f'narrowed {label} by negating "!{neg}" after "{pos}"'
    return None


def _describe_ignore_narrowing(  # noqa: C901, PLR0912 - parity with gate-decisions-workflows.mjs
    before: list[str] | None, after: list[str] | None, label: str
) -> str | None:
    if after is None:
        return None
    old = before or []
    if old == after:
        return None
    after_pos = [p for p in after if not p.startswith("!")]
    for pat in after_pos:
        old_cover_idx = -1
        for i in range(len(old) - 1, -1, -1):
            if not old[i].startswith("!") and _pattern_subsumes(old[i], pat):
                old_cover_idx = i
                break
        if old_cover_idx < 0:
            return f'narrowed trigger by adding {label} "{pat}"'
        old_reinc_after = [p[1:] for p in old[old_cover_idx + 1 :] if p.startswith("!")]
        after_idx = len(after) - 1 - after[::-1].index(pat)
        after_reinc_after = [p[1:] for p in after[after_idx + 1 :] if p.startswith("!")]
        for reinc in old_reinc_after:
            if not any(_pattern_subsumes(kept, reinc) for kept in after_reinc_after):
                return f'narrowed trigger by overriding {label} re-inclusion "!{reinc}"'
    for i, item in enumerate(old):
        if not item.startswith("!"):
            continue
        reinc = item[1:]
        if not after_pos:
            continue
        after_reinc_idx = -1
        for j in range(len(after) - 1, -1, -1):
            if after[j].startswith("!") and _pattern_subsumes(after[j][1:], reinc):
                after_reinc_idx = j
                break
        if after_reinc_idx < 0:
            return f'narrowed trigger by removing {label} re-inclusion "!{reinc}"'
        old_pos_after = [p for p in old[i + 1 :] if not p.startswith("!")]
        after_pos_after = [p for p in after[after_reinc_idx + 1 :] if not p.startswith("!")]
        for pos in after_pos_after:
            if not any(_pattern_subsumes(prev, pos) for prev in old_pos_after):
                return f'narrowed trigger by ignoring "{pos}" after {label} "!{reinc}"'
    return None


def _describe_types_narrowing(
    before: list[str] | None, after: list[str] | None, trigger: str
) -> str | None:
    if after is None:
        return None
    base = before if before is not None else list(_DEFAULT_TYPES.get(trigger, ()))
    if not base:
        return f"added {trigger}.types filter"
    after_set = set(after)
    for item in base:
        if item not in after_set:
            return f'narrowed {trigger}.types by removing "{item}"'
    return None


def _git_show(root: Path, ref: str, path: str) -> str | None:
    try:
        return git_out(root, "show", f"{ref}:{path}", timeout=_GIT_SECONDS)
    except GitError:
        return None


def _workflow_before_decision(
    root: Path | None, default_commit: str | None, entry: Entry, wf_file: str
) -> WorkflowTrigger | None:
    """Read `wf_file` right before `entry.id.json` landed on the default branch, if in git.

    For `retired` entries without a committed decision file (or where the workflow was removed
    in a different commit), falls back to the commit that deleted `wf_file`.
    """
    if root is None or default_commit is None:
        return None
    decision_path = f"{DECISIONS_FOLDER}/{entry.id}.json"
    text: str | None = None
    try:
        added = git_out(
            root,
            "log",
            "--diff-filter=A",
            "-n",
            "1",
            "--format=%H",
            default_commit,
            "--",
            decision_path,
            timeout=_GIT_SECONDS,
        ).strip()
    except GitError:
        added = ""
    if added:
        text = _git_show(root, f"{added}^1", f"{WORKFLOWS}{wf_file}")
    if text is None and entry.kind == "retired":
        try:
            deleted = git_out(
                root,
                "log",
                "-m",
                "--first-parent",
                "--diff-filter=D",
                "-n",
                "1",
                "--format=%H",
                default_commit,
                "--",
                f"{WORKFLOWS}{wf_file}",
                timeout=_GIT_SECONDS,
            ).strip()
        except GitError:
            deleted = ""
        if deleted:
            text = _git_show(root, f"{deleted}^1", f"{WORKFLOWS}{wf_file}")
    return parse_workflow_trigger(text)


def _trigger_path_events(
    trigger: WorkflowTrigger, job_matcher: JobMatcher | None
) -> frozenset[str]:
    events = trigger.events
    if job_matcher is not None:
        job_key: str | None = None
        if job_matcher.yaml_id is not None and job_matcher.yaml_id in trigger.jobs:
            job_key = job_matcher.yaml_id
        else:
            matched = [
                jid
                for jid, (display, _cond) in trigger.jobs.items()
                if display in job_matcher.display_names
            ]
            if len(matched) == 1:
                job_key = matched[0]
        if job_key is not None:
            eff = _effective_job_events(trigger, job_key)
            if eff is not None:
                events = eff
    return events & _PATH_EVENTS


def _eligible_path_events(
    prior_trigger: WorkflowTrigger | None,
    cur_trigger: WorkflowTrigger | None,
    job_matcher: JobMatcher | None,
    *,
    may_lack_removed_events: bool = False,
) -> frozenset[str]:
    """Path-gated events (`pull_request`, `merge_group`) this target could have run on
    before the decision, from the pre-decision workflow YAML when available."""
    if prior_trigger is not None:
        path_events = _trigger_path_events(prior_trigger, job_matcher)
        if path_events or not may_lack_removed_events:
            return path_events
    if cur_trigger is not None:
        path_events = _trigger_path_events(cur_trigger, job_matcher)
        if path_events or not may_lack_removed_events:
            return path_events
    return _PATH_EVENTS


def _target_outcome_in_run(
    run: dict,
    record: Record,
    known: Known | None,
    wf_file: str,
    job_matcher: JobMatcher | None,
    check_target: str | None,
) -> str | None:
    """How `target` ended in `run`: `'failed'`, `'passed'`, `'skipped'`, or None."""
    if check_target is not None:
        steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
        shape = record.shapes.get(steps["shape"]) if steps and steps.get("shape") else None
        if steps is None or shape is None or known is None:
            return None
        group = record.groups.get(f"group:{run['run']}:{run['attempt']}")
        attempt = outcomes(wf_file, steps, shape, group, known)
        exact = attempt.checks.get(check_target)
        group_prefix = f"{check_target} / "
        matched = (
            [exact]
            if exact is not None
            else [
                info
                for cid, info in attempt.checks.items()
                if cid.startswith(group_prefix)
                or (
                    (job_matcher is None or job_matcher.matches_job_name(info[2]))
                    and (info[3] == check_target or info[4] == check_target)
                )
            ]
        )
        if not matched:
            return None
        if any(info[0] == "failed" for info in matched):
            return "failed"
        if any(info[0] == "passed" for info in matched):
            return "passed"
        return "skipped"
    if job_matcher is not None:
        places, steps, shape = _run_job_places(run, record, job_matcher)
        if steps is None or shape is None or not places:
            return None
        ran_places = [p for p in places if _job_ran_in_attempt(steps, shape, p)]
        if not ran_places:
            return "skipped"
        if any(_job_failed_in_attempt(steps, p) for p in ran_places):
            return "failed"
        ends = steps.get("conclusions")
        if ends is None or all(p < len(ends) and ends[p][0] == "success" for p in ran_places):
            return "passed"
        return "skipped"
    conc = run.get("conclusion")
    if conc in _FAILED_CONCLUSIONS:
        return "failed"
    if conc == "success":
        return "passed"
    return "skipped"


class DecisionTracker:
    """Evaluates workflow/check decisions (`moved-to-daily`, `trigger-narrowed`, `retired`)
    against collected runs and detects undecided workflow narrowings on the default branch."""

    def __init__(
        self,
        root: Path | None,
        record: Record,
        known: Known | None,
        decisions: Decisions,
        now: datetime,
    ) -> None:
        self.root = root
        self.record = record
        self.known = known
        self.decisions = decisions
        self.now = now
        self.entries_by_id = {e.id: e for e in decisions.entries}
        self.verdicts, _ = verdict_workflows(root, record) if root is not None else (set(), [])

        head_bases: dict[str, set[str]] = {}
        for line in record.runs.values():
            if line.get("head") and line.get("base"):
                head_bases.setdefault(line["head"], set()).add(line["base"])
        self.inferred_base = {h: next(iter(bs)) for h, bs in head_bases.items() if len(bs) == 1}

        self.all_runs_by_id = by_run(record)
        self.latest_runs: list[tuple[datetime, dict]] = []
        for held in self.all_runs_by_id.values():
            latest = held[max(held)]
            if latest.get("status") != "completed" or latest.get("event") not in EVENTS:
                continue
            created = parse_time(latest.get("created"))
            if created is not None:
                self.latest_runs.append((created, latest))
        self.latest_runs.sort(key=lambda pair: (pair[0], pair[1]["run"]))

        self._triggers: dict[str, WorkflowTrigger | None] = {}

    def _default_trigger(self, wf_file: str) -> WorkflowTrigger | None:
        if wf_file not in self._triggers:
            text = (
                _git_show(self.root, self.decisions.commit, f"{WORKFLOWS}{wf_file}")
                if self.root is not None and self.decisions.commit
                else None
            )
            self._triggers[wf_file] = parse_workflow_trigger(text)
        return self._triggers[wf_file]

    def _job_matcher(self, wf_file: str, job_name: str | None) -> JobMatcher | None:
        if job_name is None:
            return None
        matcher, _err = _resolve_job(
            wf_file, job_name, self._default_trigger(wf_file), self.known, self.record
        )
        if matcher is not None:
            return matcher
        return JobMatcher(job_name, job_name, [], {job_name})

    def _cutoff(self, entry: Entry) -> datetime:
        if entry.replaced_by and entry.replaced_by in self.entries_by_id:
            rep = self.entries_by_id[entry.replaced_by]
            return datetime(rep.day.year, rep.day.month, rep.day.day, tzinfo=UTC) + timedelta(
                days=1
            )
        return self.now

    def enrich(self, entry: Entry, row: dict) -> None:  # noqa: C901, PLR0912, PLR0915
        """Add post-decision outcome fields (`scheduled_failures`, `contradicted_by`, `since`,
        `failures_elsewhere`) to `row` in place."""
        data = entry.data
        if entry.kind not in ("moved-to-daily", "trigger-narrowed", "retired"):
            return

        target = data["target"]
        wf_file = target["workflow"]
        job_matcher = self._job_matcher(wf_file, target.get("job"))
        check_target = target.get("check")
        after = datetime(entry.day.year, entry.day.month, entry.day.day, tzinfo=UTC) + timedelta(
            days=1
        )
        cutoff = self._cutoff(entry)

        window_runs = [
            (created, run) for created, run in self.latest_runs if after <= created < cutoff
        ]
        target_runs = [
            (created, run)
            for created, run in window_runs
            if _file(run["workflow"]) == wf_file and run["conclusion"] not in NOT_RUN
        ]

        if entry.kind == "moved-to-daily":
            sched_runs = [(c, r) for c, r in target_runs if r["event"] == "schedule"]
            passed_heads: set[str] = set()
            for _c, run in sched_runs:
                held_attempts = self.all_runs_by_id.get(run["run"], {run["attempt"]: run})
                for att in held_attempts.values():
                    if att.get("status") != "completed" or att.get("conclusion") in NOT_RUN:
                        continue
                    if (
                        att.get("head")
                        and _target_outcome_in_run(
                            att, self.record, self.known, wf_file, job_matcher, check_target
                        )
                        == "passed"
                    ):
                        passed_heads.add(att["head"])
            failed_sched: list[tuple[datetime, dict]] = []
            for created, run in sched_runs:
                held_attempts = self.all_runs_by_id.get(run["run"], {run["attempt"]: run})
                failed_here: list[tuple[datetime, dict]] = []
                for att in held_attempts.values():
                    if att.get("status") != "completed" or att.get("conclusion") in NOT_RUN:
                        continue
                    if (
                        _target_outcome_in_run(
                            att, self.record, self.known, wf_file, job_matcher, check_target
                        )
                        == "failed"
                    ):
                        if att.get("head") and att["head"] in passed_heads:
                            continue  # passed on another attempt at the same commit
                        att_created = parse_time(att.get("created")) or created
                        failed_here.append((att_created, att))
                if failed_here:
                    newest_att = max(failed_here, key=lambda pair: (pair[0], pair[1]["attempt"]))
                    failed_sched.append(newest_att)
            row["scheduled_failures"] = len(failed_sched)
            if failed_sched and entry.standing:
                newest = max(
                    failed_sched,
                    key=lambda pair: (pair[0], pair[1]["run"], pair[1]["attempt"]),
                )[1]
                row["state"] = "contradicted"
                row["contradicted_by"] = {
                    "run": newest["run"],
                    "attempt": newest["attempt"],
                    "created": newest["created"],
                }

        cur_trigger = self._default_trigger(wf_file)
        has_queue = cur_trigger is not None and "queue" in cur_trigger.jobs

        # Observed mean duration (seconds) of this target on runs since `entry.day`, else replay.
        observed_secs: list[float] = []
        for _c, run in target_runs:
            if job_matcher is not None:
                places, steps, shape = _run_job_places(run, self.record, job_matcher)
                if (
                    steps is None
                    or shape is None
                    or not any(_job_ran_in_attempt(steps, shape, p) for p in places)
                ):
                    continue
            elif run["event"] == "merge_group":
                if merge_group_gated_ran(run, self.record, cur_trigger) is not True:
                    continue
            exclude_queue = run["event"] == "merge_group" and has_queue and job_matcher is None
            sec = _run_seconds(
                run,
                self.record,
                job_matcher,
                exclude_queue=exclude_queue,
                trigger=cur_trigger,
            )
            if sec > 0:
                observed_secs.append(sec)
        replay_meta = data.get("replay") if isinstance(data.get("replay"), dict) else None
        if observed_secs:
            mean_sec = sum(observed_secs) / len(observed_secs)
        elif replay_meta and replay_meta.get("runs_skipped", 0) > 0:
            mean_sec = (replay_meta["minutes"] * 60.0) / replay_meta["runs_skipped"]
        else:
            mean_sec = 0.0

        if entry.kind == "trigger-narrowed":
            self._enrich_trigger_narrowed(
                entry,
                row,
                wf_file,
                cur_trigger,
                job_matcher,
                window_runs,
                target_runs,
                mean_sec,
            )
        elif entry.kind in ("moved-to-daily", "retired"):
            self._enrich_moved_or_retired(
                entry, row, wf_file, cur_trigger, job_matcher, window_runs, mean_sec
            )

    def _enrich_trigger_narrowed(  # noqa: C901, PLR0912, PLR0913 - post-narrowing savings
        self,
        entry: Entry,
        row: dict,
        wf_file: str,
        cur_trigger: WorkflowTrigger | None,
        job_matcher: JobMatcher | None,
        window_runs: list[tuple[datetime, dict]],
        target_runs: list[tuple[datetime, dict]],
        mean_sec: float,
    ) -> None:
        if job_matcher is not None:
            return
        replay_meta = entry.data.get("replay")
        new_paths: list[str] | None = (
            list(replay_meta["paths"])
            if isinstance(replay_meta, dict) and isinstance(replay_meta.get("paths"), list)
            else None
        )
        if new_paths is None:
            new_paths = cur_trigger.paths if cur_trigger else None
        if new_paths is None:
            return

        prior_trigger = _workflow_before_decision(self.root, self.decisions.commit, entry, wf_file)
        old_paths: list[str] | None = prior_trigger.paths if prior_trigger else None
        old_ignore: list[str] | None = prior_trigger.paths_ignore if prior_trigger else None
        has_prior = prior_trigger is not None
        pos_only = [p for p in new_paths if not p.startswith("!")] if new_paths else []
        has_negation = bool(new_paths) and len(pos_only) < len(new_paths or [])
        if not has_prior and not has_negation:
            return
        eligible_events = _eligible_path_events(prior_trigger, cur_trigger, job_matcher)

        # (event, head) pairs where `wf_file` actually ran gated jobs (not queue-only skips)
        wf_ran_keys: set[tuple[str, str]] = set()
        for _c, run in target_runs:
            if run["event"] not in eligible_events or not run.get("head"):
                continue
            if run["event"] == "merge_group":
                if merge_group_gated_ran(run, self.record, cur_trigger) is False:
                    continue
            wf_ran_keys.add((run["event"], run["head"]))

        # All distinct (event, head) pairs observed on eligible events in the post-decision window
        seen_changes: dict[tuple[str, str], list[dict]] = {}
        for _c, run in window_runs:
            if run["event"] in eligible_events and run.get("head"):
                seen_changes.setdefault((run["event"], run["head"]), []).append(run)

        skipped_count = 0
        elsewhere_failures = 0
        for (ev, head), runs_here in seen_changes.items():
            if (ev, head) in wf_ran_keys:
                continue
            base_sha = next(
                (r.get("base") for r in runs_here if r.get("base")),
                self.inferred_base.get(head),
            )
            paths_line = (
                self.record.paths.get(f"paths:{base_sha}:{head}") if base_sha and head else None
            )
            if paths_line is None or paths_line.get("status") != "read":
                continue
            files = paths_line.get("files") or []
            if not files or paths_line.get("truncated"):
                continue
            if new_paths is not None and any(path_matches(p, new_paths) for p in files):
                continue
            if has_prior:
                if old_paths is not None:
                    would_have_run = any(path_matches(p, old_paths) for p in files)
                elif old_ignore is not None:
                    would_have_run = any(not path_matches(p, old_ignore) for p in files)
                else:
                    would_have_run = True
            else:
                would_have_run = any(path_matches(p, pos_only) for p in files)
            if not would_have_run:
                continue
            skipped_count += 1
            if any(
                r["workflow"] not in self.verdicts and r.get("conclusion") in _FAILED_CONCLUSIONS
                for r in runs_here
            ):
                elsewhere_failures += 1

        row["since"] = {
            "runs_skipped": skipped_count,
            "minutes": round(skipped_count * mean_sec / 60),
        }
        row["failures_elsewhere"] = elsewhere_failures

    def _enrich_moved_or_retired(  # noqa: C901, PLR0912, PLR0913 - post-move savings
        self,
        entry: Entry,
        row: dict,
        wf_file: str,
        cur_trigger: WorkflowTrigger | None,
        job_matcher: JobMatcher | None,
        window_runs: list[tuple[datetime, dict]],
        mean_sec: float,
    ) -> None:
        prior_trigger = _workflow_before_decision(self.root, self.decisions.commit, entry, wf_file)
        eligible_events = _eligible_path_events(
            prior_trigger,
            cur_trigger,
            job_matcher,
            may_lack_removed_events=entry.kind == "moved-to-daily",
        )
        wf_ran_keys: set[tuple[str, str]] = set()
        seen_changes: dict[tuple[str, str], list[dict]] = {}
        for _c, run in window_runs:
            if run["event"] not in eligible_events or not run.get("head"):
                continue
            key = (run["event"], run["head"])
            seen_changes.setdefault(key, []).append(run)
            if _file(run["workflow"]) == wf_file and run["conclusion"] not in NOT_RUN:
                if job_matcher is None:
                    if (
                        run["event"] == "merge_group"
                        and merge_group_gated_ran(run, self.record, cur_trigger) is False
                    ):
                        continue
                    wf_ran_keys.add(key)
                else:
                    places, steps, shape = _run_job_places(run, self.record, job_matcher)
                    if (
                        steps is not None
                        and shape is not None
                        and any(_job_ran_in_attempt(steps, shape, p) for p in places)
                    ):
                        wf_ran_keys.add(key)
        filter_trigger = prior_trigger if prior_trigger is not None else cur_trigger
        pre_paths = filter_trigger.paths if filter_trigger is not None else None
        pre_ignore = filter_trigger.paths_ignore if filter_trigger is not None else None
        has_path_filter = pre_paths is not None or pre_ignore is not None
        skipped_count = 0
        for key, runs_here in seen_changes.items():
            if key in wf_ran_keys:
                continue
            head = key[1]
            base_sha = next(
                (r.get("base") for r in runs_here if r.get("base")),
                self.inferred_base.get(head),
            )
            paths_line = (
                self.record.paths.get(f"paths:{base_sha}:{head}") if base_sha and head else None
            )
            if has_path_filter:
                if paths_line is None or paths_line.get("status") != "read":
                    continue
                files = paths_line.get("files") or []
                if pre_paths is not None:
                    matched = any(path_matches(f, pre_paths) for f in files)
                elif pre_ignore is not None:
                    matched = any(not path_matches(f, pre_ignore) for f in files)
                else:
                    matched = True
                if not matched:
                    continue
            skipped_count += 1
        row["since"] = {
            "runs_skipped": skipped_count,
            "minutes": round(skipped_count * mean_sec / 60),
        }


_MATRIX_EXPR = re.compile(r"\$\{\{[^}]*\}\}")


def _job_matches_target(job_id: str, job_name: str, target_job: str) -> bool:
    """Match a workflow job against `target.job`, including matrix legs."""
    if target_job in (job_id, job_name):
        return True
    if target_job.startswith(f"{job_name} (") or target_job.startswith(f"{job_id} ("):
        return True
    if "${{" in job_name:
        parts = [re.escape(piece) for piece in _MATRIX_EXPR.split(job_name)]
        pattern = "^" + ".*".join(parts) + "$"
        if re.match(pattern, target_job):
            return True
    return False


def _step_matches_target(step: _ParsedStep, check: str) -> bool:
    if check == step.label:
        return True
    if step.cmd and check in (step.cmd, f"Run {step.cmd}"):
        return True
    return False


def _step_matches_check(
    wf_file: str, job_id: str, job_name: str, step: _ParsedStep, check: str
) -> bool:
    prefix = f"{wf_file} / "
    if check.startswith(prefix):
        parts = check[len(prefix) :].split(" / ")
        if len(parts) != 2:  # noqa: PLR2004
            return False
        return _job_matches_target(job_id, job_name, parts[0]) and _step_matches_target(
            step, parts[1]
        )
    return _step_matches_target(step, check)


def _covered_by_decision(  # noqa: PLR0913 - scope-accurate parity with coversJobNarrowing
    decisions: Decisions,
    added_ids: set[str],
    wf_file: str,
    job_id: str | None,
    job_name: str | None,
    step: _ParsedStep | None,
    kinds: tuple[str, ...],
) -> bool:
    for entry in decisions.entries:
        if entry.id not in added_ids:
            continue
        if entry.kind not in kinds:
            continue
        target = entry.data.get("target")
        if not isinstance(target, dict) or target.get("workflow") != wf_file:
            continue
        tjob = target.get("job")
        tcheck = target.get("check")
        if job_id is None:
            if tjob is None and tcheck is None:
                return True
            continue
        jname = job_name or job_id
        if tcheck is not None:
            if step is None:
                continue
            if tjob is not None and not _job_matches_target(job_id, jname, str(tjob)):
                continue
            if _step_matches_check(wf_file, job_id, jname, step, str(tcheck)):
                return True
            continue
        if tjob is None or _job_matches_target(job_id, jname, str(tjob)):
            return True
    return False


_REMOVED_PATH = re.compile(r'by removing "([^"]+)"$')


def _explain_unproved(reason: str | None, proofs: Mapping[str, MoveProof]) -> str | None:
    """Add why an archived glob's move was not proved to the removal it caused."""
    found = _REMOVED_PATH.search(reason or "")
    proof = proofs.get(found[1]) if found else None
    if reason is None or proof is None or proof.proved:
        return reason
    return f"{reason} (archive move not proved: {proof.reason})"


def _diff_workflow_narrowings(  # noqa: C901, PLR0912 - mirrors gate-decisions-workflows.mjs
    before: _ParsedWorkflow,
    after: _ParsedWorkflow | None,
    proofs: Mapping[str, MoveProof] | None = None,
) -> list[tuple[str, str | None, str | None, _ParsedStep | None, tuple[str, ...]]]:
    """Return `(change_desc, job_id, job_name, step, allowed_kinds)` for each narrowing.

    `proofs` maps archived scenarios globs to their move proofs (`archived_move_proofs`): a
    proved glob dropped from `pull_request` or `push` is no narrowing, and an unproved one says
    why, as in gate-decisions-workflows.mjs."""
    proofs = proofs or {}
    found: list[tuple[str, str | None, str | None, _ParsedStep | None, tuple[str, ...]]] = []
    if after is None:
        return [("removed workflow", None, None, None, ("retired",))]
    for ev in sorted(before.events):
        if ev not in after.events:
            allowed: tuple[str, ...] = (
                ("trigger-narrowed", "moved-to-daily", "retired")
                if ev in ("pull_request", "merge_group") and "schedule" in after.events
                else ("trigger-narrowed", "retired")
            )
            found.append((f'removed event "{ev}"', None, None, None, allowed))
    if "schedule" in before.events and "schedule" in after.events:
        for cron in before.schedules:
            if cron not in after.schedules:
                found.append(
                    (
                        f'removed schedule "{cron}"',
                        None,
                        None,
                        None,
                        ("trigger-narrowed", "retired"),
                    )
                )
    for trigger in ("pull_request", "push", "merge_group"):
        if trigger not in before.events or trigger not in after.events:
            continue
        bf = before.filters.get(trigger, _ParsedFilter())
        af = after.filters.get(trigger, _ParsedFilter())
        kept = (
            bf.paths
            if bf.paths is None or trigger not in ARCHIVE_MOVE_EVENTS
            else [p for p in bf.paths if not (p in proofs and proofs[p].proved)]
        )
        for reason in (
            _explain_unproved(_describe_path_narrowing(kept, af.paths, f"{trigger}.paths"), proofs),
            _describe_ignore_narrowing(bf.paths_ignore, af.paths_ignore, f"{trigger}.paths-ignore"),
            _describe_path_narrowing(bf.branches, af.branches, f"{trigger}.branches"),
            _describe_ignore_narrowing(
                bf.branches_ignore, af.branches_ignore, f"{trigger}.branches-ignore"
            ),
            _describe_types_narrowing(bf.types, af.types, trigger),
        ):
            if reason is not None:
                found.append((reason, None, None, None, ("trigger-narrowed", "retired")))
    removed_jobs = [jid for jid in before.jobs if jid not in after.jobs]
    for jid, (jname, after_if, after_steps) in after.jobs.items():
        before_job = before.jobs.get(jid)
        before_if = before_job[1] if before_job else None
        if (
            after_if
            and EVENT_REF.search(after_if)
            and after_if != before_if
            and (before_job is not None or bool(removed_jobs))
            and not is_event_widening_or_same(
                before_if if before_job is not None else None, after_if, after.events
            )
        ):
            found.append(
                (
                    f'job "{jid}" narrowed event condition ({after_if})',
                    jid,
                    jname,
                    None,
                    NARROWING_KINDS,
                )
            )
        before_steps: dict[str, str | None] = {}
        for bst in before_job[2] if before_job else []:
            if bst.key not in before_steps:
                before_steps[bst.key] = bst.cond
        after_step_keys = {st.key for st in after_steps}
        removed_steps = [k for k in before_steps if k not in after_step_keys]
        for st in after_steps:
            sif = st.cond
            if not (sif and EVENT_REF.search(sif)):
                continue
            prev_present = st.key in before_steps
            prev_if = before_steps.get(st.key)
            if sif == prev_if:
                continue
            if (
                prev_present or bool(removed_steps) or (before_job is None and bool(removed_jobs))
            ) and not is_event_widening_or_same(
                prev_if if prev_present else None, sif, after.events
            ):
                found.append(
                    (
                        f'job "{jid}" step "{st.label}" narrowed event condition ({sif})',
                        jid,
                        jname,
                        st,
                        NARROWING_KINDS,
                    )
                )
    return found


def _parse_undecided_log(
    raw_log: str,
    since: datetime,
    until: datetime,
) -> list[tuple[str, str, str, list[list[str]], set[str]]]:
    """Parse one `git log --first-parent -m --name-status` stream into per-commit records."""
    commits: list[tuple[str, str, str, list[list[str]], set[str]]] = []
    decision_prefix = f"{DECISIONS_FOLDER}/"
    current: tuple[str, str, str, list[list[str]], set[str]] | None = None
    for line in raw_log.splitlines():
        if line.startswith("COMMIT:"):
            parts = line[7:].split("\x00")
            current = None
            if len(parts) < 3:  # noqa: PLR2004
                continue
            sha, landed_iso, parents = parts[0], parts[1], parts[2].split()
            if not parents:
                continue  # root commit
            landed = parse_time(landed_iso)
            if landed is None or not since <= landed < until:
                continue
            current = (sha, landed_iso, parents[0], [], set())
            commits.append(current)
            continue
        if current is None or not line.strip():
            continue
        dparts = line.split("\t")
        if len(dparts) < 2:  # noqa: PLR2004
            continue
        status_code = dparts[0]
        rel_path = dparts[-1]
        if (
            status_code.startswith("A")
            and rel_path.startswith(decision_prefix)
            and rel_path.endswith(".json")
        ):
            current[4].add(rel_path[len(decision_prefix) : -5])
            continue
        if rel_path.startswith(WORKFLOWS) or (
            status_code.startswith("R") and len(dparts) >= 3 and dparts[1].startswith(WORKFLOWS)  # noqa: PLR2004
        ):
            current[3].append(dparts)
    return commits


def find_undecided(  # noqa: C901, PLR0912 - first-parent workflow diff scan
    root: Path | None,
    decisions: Decisions,
    since: datetime,
    until: datetime,
) -> list[dict]:
    """Workflow narrowings landed on the default branch in `[since, until)` with no covering
    decision entry added with that change."""
    if root is None:
        return []
    found = default_ref(root)
    if found is None:
        return []
    _ref, tip = found
    try:
        raw_log = git_out(
            root,
            "log",
            "--first-parent",
            f"--since={since.isoformat()}",
            "-m",
            "--name-status",
            "--format=COMMIT:%H%x00%cI%x00%P",
            tip,
            "--",
            WORKFLOWS,
            DECISIONS_FOLDER,
            timeout=_GIT_SECONDS,
        )
    except GitError:
        return []
    undecided: list[dict] = []
    seen_keys: set[tuple[str, str]] = set()
    for sha, landed_iso, parent, wf_lines, added_ids in _parse_undecided_log(raw_log, since, until):
        for dparts in wf_lines:
            status_code = dparts[0]
            rel_path = dparts[-1]
            if status_code.startswith("A"):
                continue  # newly added workflow is not a narrowing
            if status_code.startswith("R"):
                # Match gate-decisions-workflows.mjs: renaming a workflow removes the old file
                # (which requires a `retired` decision) and adds a new file.
                old_path = dparts[1]
                if not old_path.endswith((".yml", ".yaml")):
                    continue
                wf_file = _file(old_path)
                before_wf = _parse_workflow_full(_git_show(root, parent, old_path))
                if before_wf is None:
                    continue
                after_wf = None
            else:
                if not rel_path.endswith((".yml", ".yaml")):
                    continue
                wf_file = _file(rel_path)
                before_wf = _parse_workflow_full(_git_show(root, parent, rel_path))
                if before_wf is None:
                    continue
                after_wf = (
                    None
                    if status_code.startswith("D")
                    else _parse_workflow_full(_git_show(root, sha, rel_path))
                )
            proofs = (
                None
                if after_wf is None
                else archived_move_proofs(
                    root, base=parent, head=sha, before=before_wf, after=after_wf
                )
            )
            narrowings = _diff_workflow_narrowings(before_wf, after_wf, proofs)
            if not narrowings:
                continue
            for change, job_id, job_name, step_obj, allowed in narrowings:
                if _covered_by_decision(
                    decisions, added_ids, wf_file, job_id, job_name, step_obj, allowed
                ):
                    continue
                dedupe_key = (wf_file, change)
                if dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)
                undecided.append(
                    {
                        "workflow": wf_file,
                        "commit": sha,
                        "landed": landed_iso,
                        "change": change,
                    }
                )
    return undecided
