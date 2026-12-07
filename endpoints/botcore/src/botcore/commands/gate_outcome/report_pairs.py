"""Failure-to-pass pair labels, catch counts, missed findings, and review comparison for
`gate-outcome-report --by check` (Phase 3C, lushly-dev/afd#3489).

Reads deduplicated `pair` lines from the gate outcome record for the reporting window, aggregates
per-`(check, where)` failure streak counts, label distributions, confirmed/likely catches, and
named-test coverage, and (when `reviews` has been collected) weighs each catch against review
passes on the same tree or a later tree differing in no file the check covers.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.gate_outcome.collect import share
from botcore.commands.gate_outcome.decisions import Decisions, file_ref, read_decisions
from botcore.commands.gate_outcome.evidence import is_digest
from botcore.commands.gate_outcome.evidence_read import (
    Finding,
    in_window,
    read_evidence,
    under,
)
from botcore.commands.gate_outcome.pairs import held_since, held_unpaired
from botcore.commands.gate_outcome.pairs_diff import (
    PAIR_LABELS,
    git_branch_trees,
    git_commit_trees,
    git_diff_tree_paths,
    git_is_ancestor,
    git_test_titles_in_tree,
    git_tree_of,
    normalize_repo_path,
)
from botcore.commands.gate_outcome.pairs_schema import dedupe_pairs, verify_cwds_by_check
from botcore.commands.gate_outcome.record import MISSING_TEST, Record, parse_time

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.checks import Known

CATCH_LABELS = ("confirmed-catch", "likely-catch")
REVIEW_VERDICTS = ("review-reported", "review-missed", "not-reviewed")
MIN_REVIEW_RATE = 10
MAX_REVIEW_MODELS = 5
MAX_EXAMPLE_TESTS = 5
_LOCAL_DIFF_MERGE_HORIZON = timedelta(days=60)
ALLOWED_WHERE = frozenset(
    ("pull_request", "merge_group", "schedule", "push", "workflow_dispatch", "local")
)


@dataclass
class RowPairStats:
    """Pair-derived metrics attached to one `(check, where)` row."""

    failures: int = 0
    labels: Counter = field(default_factory=Counter)
    review: Counter = field(default_factory=Counter)
    model_read: Counter = field(default_factory=Counter)
    model_reported: Counter = field(default_factory=Counter)
    findings_passed: int | None = None
    has_reviews: bool = False
    has_runs: bool = False

    def to_fields(self, limit: int = 75) -> dict:
        labels = {label: self.labels[label] for label in PAIR_LABELS} if self.failures else {}
        out: dict = {
            "failures": self.failures,
            "labels": labels,
            "catches": {
                "confirmed": self.labels["confirmed-catch"],
                "likely": self.labels["likely-catch"],
            },
        }
        if self.has_reviews:
            out["findings_passed"] = (self.findings_passed or 0) if self.has_runs else None
            rev_counts = {verdict: self.review[verdict] for verdict in REVIEW_VERDICTS}
            if self.review["unknown"]:
                rev_counts["unknown"] = self.review["unknown"]
            out["review"] = rev_counts
            model_cap = min(limit, MAX_REVIEW_MODELS)
            models = sorted(
                self.model_read.keys(),
                key=lambda m: (-self.model_read[m], -self.model_reported[m], m),
            )
            out["review_by_model"] = [
                {"model": m, "read": self.model_read[m], "reported": self.model_reported[m]}
                for m in models[:model_cap]
            ]
            if len(models) > model_cap:
                out["review_by_model_more"] = len(models) - model_cap
            reviewed = self.review["review-reported"] + self.review["review-missed"]
            if reviewed < MIN_REVIEW_RATE:
                out["review_rates"] = "too-few"
            else:
                out["review_rates"] = "given"
                out["review_reported_per_100"] = round(
                    100 * self.review["review-reported"] / reviewed, 1
                )
        return out


@dataclass
class PairReport:
    """Windowed pair aggregation across all checks in scope."""

    by_row: dict[tuple[str, str], RowPairStats] = field(default_factory=dict)
    named_tests_share: dict[str, float] = field(default_factory=dict)
    examples: list[dict] = field(default_factory=list)
    findings_passed_by_check: Counter = field(default_factory=Counter)
    has_reviews: bool = False
    has_runs: bool = False
    review_unreadable: int = 0
    warnings: list[str] = field(default_factory=list)
    covered_ci_runs: set[int] = field(default_factory=set)
    covered_local_runs: set[str] = field(default_factory=set)
    covered_pr_spans: list[tuple[str, int, datetime, datetime | None]] = field(default_factory=list)
    covered_folded_pr_spans: list[tuple[str, datetime, datetime]] = field(default_factory=list)
    covered_non_pr_spans: list[tuple[str, datetime, datetime]] = field(default_factory=list)


@dataclass
class _ReviewMatch:
    pr: int | None
    verdict: str  # "review-reported" | "review-missed" | "not-reviewed" | "unknown"
    reviewed_tree: str | None = None
    finding: dict | None = None
    models_read: set[str] = field(default_factory=set)
    models_reported: set[str] = field(default_factory=set)


def _check_covers(known: Known | None, workflow: str, cwd: str | None, path: str) -> bool:
    norm = normalize_repo_path(path)
    if cwd is not None:
        norm_cwd = normalize_repo_path(cwd).rstrip("/")
        if norm_cwd not in ("", "."):
            return under(norm, norm_cwd)
    if known is not None and not known.error and workflow in known.files:
        return known.owns(workflow, norm)
    return True


def _finding_touches(finding: Finding, changed: set[str]) -> bool:
    if not changed:
        return False
    if finding.file is not None and normalize_repo_path(finding.file) in changed:
        return True
    for raw in finding.files:
        ref = file_ref(raw)
        if ref is not None and normalize_repo_path(ref[0]) in changed:
            return True
    return False


def _clean_facts(facts: object, test_changes: object = None) -> dict:
    cleaned: dict = {}
    if isinstance(facts, dict):
        for key, value in facts.items():
            if value is None:
                continue
            cleaned[key] = value
    if isinstance(test_changes, list) and test_changes:
        cleaned["test_changes"] = list(test_changes)
    return cleaned


def _changed_files_truncated(pair: dict) -> bool:
    """Whether `pair["changed_files"]` dropped files due to `MAX_CHANGED_FILES`."""
    facts = pair.get("facts")
    if not isinstance(facts, dict):
        return False
    counts = [facts.get(key) for key in ("source", "tests", "new_tests", "dependencies", "other")]
    if not all(isinstance(v, int) for v in counts):
        return False
    total = sum(v for v in counts if isinstance(v, int))
    return total > len(pair.get("changed_files") or [])


def _workflow_in_wanted(workflow: str, wanted: set[str] | None) -> bool:
    if wanted is None:
        return True
    return workflow in wanted or f".github/workflows/{workflow}" in wanted


class _ReviewIndex:
    """Indexes reviewed PRs, pass trees, findings by `(pr, pass)`, and lazy git lookups."""

    def __init__(
        self,
        record: Record,
        known: Known | None,
        root: Path | None,
        seen: dict[str, set[str]],
        since: datetime,
        until: datetime,
    ) -> None:
        self.record = record
        self.known = known
        self.root = root
        self.seen = seen
        self._tree_cache: dict[str, str | None] = {}
        self._diff_cache: dict[tuple[str, str], list[str] | None] = {}
        self._ancestor_cache: dict[tuple[str, str], bool | None] = {}
        self._branch_trees_cache: dict[tuple[str, str], list[str]] = {}
        self._verify_cwds: dict[str, dict[str, str | None]] = {}
        self._tree_commits: dict[str, set[str]] | None = None
        self._title_cache: dict[str, dict[str, str]] = {}

        decisions = read_decisions(root) if root is not None else Decisions()
        self.decisions = decisions
        self.evidence = read_evidence(record, decisions, None, known, since, until, seen)
        self.warnings: list[str] = list(self.evidence.warnings)
        for skipped in decisions.skipped:
            self.warnings.append(f"A decision file was left out: {skipped}")
        if decisions.error:
            self.warnings.append(f"No decision file was read: {decisions.error}")

        self.reviews_by_pr: dict[int, dict] = {}
        self.reviewed_in_window: set[int] = set()
        self.tree_to_prs: dict[str, list[tuple[int, datetime | None]]] = {}
        finding_pass: dict[tuple[int, str], int] = {}

        for line in sorted(record.reviews.values(), key=lambda entry: entry["pr"]):
            if line["status"] != "reviewed":
                continue
            pr = line["pr"]
            self.reviews_by_pr[pr] = line
            merged = parse_time(line["merged"])
            if merged is not None and since <= merged < until:
                self.reviewed_in_window.add(pr)
            for _pass_num, tree, _reviewer, _effort in line["passes"]:
                if tree:
                    self.tree_to_prs.setdefault(tree, []).append((pr, merged))
            for raw in line["findings"]:
                finding_pass[(pr, raw["id"])] = raw["pass"]

        self.findings_by_pr_pass: dict[tuple[int, int], list[Finding]] = {}
        self.findings_by_pr: dict[int, list[Finding]] = {}
        self.findings_passed: Counter = Counter()
        for finding in self.evidence.findings:
            self.findings_by_pr.setdefault(finding.pr, []).append(finding)
            pnum = finding_pass.get((finding.pr, finding.ident))
            if pnum is not None:
                self.findings_by_pr_pass.setdefault((finding.pr, pnum), []).append(finding)
            if (
                finding.defect
                and in_window(finding, since, until)
                and finding.pr in self.reviewed_in_window
            ):
                for cid, result in finding.checks.items():
                    if result == "passed":
                        self.findings_passed[cid] += 1

        self.head_to_pr, self.scope_to_pr = self._build_pr_links(record)

    def _build_pr_links(self, record: Record) -> tuple[dict[str, int], dict[str, int]]:
        head_prs: dict[str, set[int]] = {}
        for line in record.runs.values():
            head, pr = line.get("head"), line.get("pr")
            if head and isinstance(pr, int):
                head_prs.setdefault(head, set()).add(pr)
        for line in record.pairs.values():
            pr = line.get("pr")
            if isinstance(pr, int):
                for key in ("failed_head", "passed_head"):
                    head = line.get(key)
                    if head:
                        head_prs.setdefault(head, set()).add(pr)
        head_to_pr = {head: next(iter(prs)) for head, prs in head_prs.items() if len(prs) == 1}
        scope_prs: dict[str, set[int]] = {}
        for line in record.verifies.values():
            scope = line.get("scope_id") or line.get("branch")
            if not scope or scope in ("main", "master"):
                continue
            head = line.get("head")
            if head and head != line.get("base") and head in head_to_pr:
                scope_prs.setdefault(scope, set()).add(head_to_pr[head])
            tree = line.get("tree")
            if tree and tree in self.tree_to_prs:
                for pr, _merged in self.tree_to_prs[tree]:
                    scope_prs.setdefault(scope, set()).add(pr)
        scope_to_pr = {s: next(iter(prs)) for s, prs in scope_prs.items() if len(prs) == 1}
        return head_to_pr, scope_to_pr

    def _ensure_tree_commits(self) -> dict[str, set[str]]:
        if self._tree_commits is not None:
            return self._tree_commits
        if self.root is None:
            self._tree_commits = {}
            return self._tree_commits
        extra: set[str] = set()
        for line in self.record.runs.values():
            if line.get("head"):
                extra.add(line["head"])
        for line in self.record.verifies.values():
            if line.get("head"):
                extra.add(line["head"])
        for line in self.record.proofs.values():
            if line.get("commit"):
                extra.add(line["commit"])
        for line in self.record.pairs.values():
            for key in ("failed_head", "passed_head"):
                if line.get(key):
                    extra.add(line[key])
        self._tree_commits = git_commit_trees(self.root, extra)
        return self._tree_commits

    def tree_of(self, commit: str | None) -> str | None:
        if not commit or self.root is None:
            return None
        if commit not in self._tree_cache:
            self._tree_cache[commit] = git_tree_of(self.root, commit)
        return self._tree_cache[commit]

    def diff_tree(self, left_tree: str, right_tree: str) -> list[str] | None:
        if self.root is None:
            return None
        key = (left_tree, right_tree)
        if key not in self._diff_cache:
            self._diff_cache[key] = git_diff_tree_paths(self.root, left_tree, right_tree)
        return self._diff_cache[key]

    def is_ancestor(self, earlier: str, later: str) -> bool | None:
        if self.root is None:
            return None
        key = (earlier, later)
        if key not in self._ancestor_cache:
            self._ancestor_cache[key] = git_is_ancestor(self.root, earlier, later)
        return self._ancestor_cache[key]

    def branch_trees(self, base: str | None, head: str | None) -> list[str]:
        if self.root is None or not base or not head:
            return []
        key = (base, head)
        if key not in self._branch_trees_cache:
            self._branch_trees_cache[key] = git_branch_trees(self.root, base, head)
        return self._branch_trees_cache[key]

    def resolve_test_names(self, pair: dict, names: list[str]) -> list[str]:
        """Resolve any `digest:<16hex>` test names against literal test titles in trusted git
        trees of this repository. Leaves unknown digests untouched."""
        if not any(is_digest(n) for n in names) or self.root is None:
            return list(names)
        tree_refs: list[str] = []
        ftree = self.failed_tree_of(pair)
        if ftree:
            tree_refs.append(ftree)
        if self.known is not None and self.known.commit:
            tree_refs.append(self.known.commit)
        resolved = list(names)
        for ref in tree_refs:
            if not any(is_digest(n) for n in resolved):
                break
            if ref not in self._title_cache:
                self._title_cache[ref] = git_test_titles_in_tree(self.root, ref)
            mapping = self._title_cache[ref]
            if mapping:
                resolved = [mapping.get(n, n) if is_digest(n) else n for n in resolved]
        return resolved

    def cwd_for_pair(self, pair: dict) -> str | None:
        if pair["source"] != "local":
            return None
        run_id = str(pair["failed_run"])
        if run_id not in self._verify_cwds:
            verify = self.record.verifies.get(f"verify:{run_id}")
            self._verify_cwds[run_id] = (
                verify_cwds_by_check(verify, self.known, self.seen) if verify else {}
            )
        return self._verify_cwds[run_id].get(pair["check"])

    def failed_commit_of(self, pair: dict) -> str | None:
        """The commit SHA that produced `failed_tree`, or None for dirty local working trees."""
        if pair["source"] == "local":
            verify = self.record.verifies.get(f"verify:{pair['failed_run']}")
            head = verify.get("head") if verify else None
            if not head:
                return None
            if verify and verify.get("clean") is True:
                return head
            ftree = pair.get("failed_tree")
            if ftree and self.tree_of(head) == ftree:
                return head
            return None
        return pair.get("failed_head")

    def failed_tree_of(self, pair: dict) -> str | None:
        if pair.get("failed_tree"):
            return pair["failed_tree"]
        return self.tree_of(self.failed_commit_of(pair))

    def _pair_base(self, pair: dict) -> str | None:
        if pair["source"] == "local":
            verify = self.record.verifies.get(f"verify:{pair['failed_run']}")
            if verify and verify.get("base"):
                return verify["base"]
            p_verify = self.record.verifies.get(f"verify:{pair.get('passed_run')}")
            if p_verify and p_verify.get("base"):
                return p_verify["base"]
        return pair.get("base")

    def _linked_pr(self, pair: dict) -> int | None:
        if pair.get("pr") is not None:
            return pair["pr"]
        local_base = self._pair_base(pair) if pair["source"] == "local" else None
        failed_commit = self.failed_commit_of(pair)
        if failed_commit and failed_commit != local_base and failed_commit in self.head_to_pr:
            return self.head_to_pr[failed_commit]
        passed_head = pair.get("passed_head")
        if passed_head and passed_head != local_base and passed_head in self.head_to_pr:
            return self.head_to_pr[passed_head]
        if pair["source"] == "local":
            for rkey in ("failed_run", "passed_run"):
                rid = pair.get(rkey)
                if rid is None:
                    continue
                verify = self.record.verifies.get(f"verify:{rid}")
                scope = (verify.get("scope_id") or verify.get("branch")) if verify else None
                if scope and scope in self.scope_to_pr:
                    return self.scope_to_pr[scope]
        return None

    def _branch_candidate_prs(self, pair: dict, failed_tree: str | None) -> set[int]:
        """Find candidate reviewed PRs for an unlinked pair using only O(1) tree lookups and
        branch-local `base..head` ancestor trees — never scanning unrelated PRs in the record."""
        found: set[int] = set()
        for tree in (failed_tree, pair.get("passed_tree")):
            if tree and tree in self.tree_to_prs:
                found.update(pr for pr, _ in self.tree_to_prs[tree])
        if self.root is not None:
            base = self._pair_base(pair)
            if base:
                for head in (self.failed_commit_of(pair), pair.get("passed_head")):
                    if not head:
                        continue
                    for anc_tree in self.branch_trees(base, head):
                        if anc_tree in self.tree_to_prs:
                            found.update(pr for pr, _ in self.tree_to_prs[anc_tree])
        return found

    def resolve_pr(self, pair: dict) -> int | None:
        linked = self._linked_pr(pair)
        if linked is not None:
            return linked
        failed_at = parse_time(pair["failed_at"])
        for tree in (self.failed_tree_of(pair), pair.get("passed_tree")):
            if not tree:
                continue
            entries = self.tree_to_prs.get(tree)
            if not entries:
                continue
            unique_prs = {pr for pr, _ in entries}
            if len(unique_prs) == 1:
                return next(iter(unique_prs))
            if failed_at is not None:
                after = [
                    (merged, pr)
                    for pr, merged in entries
                    if merged is not None and merged >= failed_at
                ]
                if after:
                    after.sort()
                    return after[0][1]
        branch_prs = self._branch_candidate_prs(pair, self.failed_tree_of(pair))
        if len(branch_prs) == 1:
            return next(iter(branch_prs))
        return None

    def match_catch(self, pair: dict) -> _ReviewMatch:  # noqa: C901, PLR0912, PLR0915
        """Compare a catch pair to the review that read its state (`review-reported`,
        `review-missed`, `not-reviewed`, or `unknown` when trees or changed files were unreadable
        or truncated)."""
        failed_commit = self.failed_commit_of(pair)
        failed_tree = self.failed_tree_of(pair)
        known_pr = self._linked_pr(pair)
        if known_pr is not None:
            rev = self.reviews_by_pr.get(known_pr)
            candidates = [rev] if rev is not None else []
        else:
            cand_prs = self._branch_candidate_prs(pair, failed_tree)
            candidates = [
                self.reviews_by_pr[pr] for pr in sorted(cand_prs) if pr in self.reviews_by_pr
            ]

        if not candidates:
            return _ReviewMatch(pr=known_pr, verdict="not-reviewed")

        if failed_tree is None:
            return _ReviewMatch(pr=known_pr, verdict="unknown")

        failed_at = parse_time(pair["failed_at"])
        cwd = self.cwd_for_pair(pair)
        changed = {normalize_repo_path(f) for f in (pair.get("changed_files") or [])}

        matched: list[tuple[tuple, dict, list[tuple[bool, list]]]] = []
        had_unreadable_diff = False

        for rev in candidates:
            rev_merged = parse_time(rev["merged"])
            passes_hit: list[tuple[bool, list]] = []
            for p_entry in rev["passes"]:
                _pass_num, rev_tree, _reviewer, _effort = p_entry
                if not rev_tree:
                    continue
                if rev_tree == failed_tree:
                    passes_hit.append((True, p_entry))
                    continue
                if self.root is None:
                    if known_pr is not None:
                        had_unreadable_diff = True
                    continue
                # Bound unlinked local diff scans to PRs merged at/after failure within horizon.
                if known_pr is None and rev_merged is not None and failed_at is not None:
                    if failed_at > rev_merged or rev_merged - failed_at > _LOCAL_DIFF_MERGE_HORIZON:
                        continue
                diff_files = self.diff_tree(rev_tree, failed_tree)
                if diff_files is None:
                    if known_pr is not None:
                        had_unreadable_diff = True
                    continue
                if any(_check_covers(self.known, pair["workflow"], cwd, f) for f in diff_files):
                    continue
                # Guard against matching a strictly earlier pre-review commit as "a later state".
                if failed_commit is not None:
                    rev_commits = self._ensure_tree_commits().get(rev_tree) or set()
                    if any(
                        rc != failed_commit and self.is_ancestor(failed_commit, rc) is True
                        for rc in rev_commits
                    ):
                        continue
                passes_hit.append((False, p_entry))
            if not passes_hit:
                continue
            has_exact = any(exact for exact, _ in passes_hit)
            merged_after = (
                rev_merged is not None and failed_at is not None and rev_merged >= failed_at
            )
            delta = (
                abs((rev_merged - failed_at).total_seconds())
                if rev_merged is not None and failed_at is not None
                else float("inf")
            )
            rank = (int(has_exact), int(merged_after), -delta, -rev["pr"])
            matched.append((rank, rev, passes_hit))

        if not matched:
            verdict = "unknown" if had_unreadable_diff else "not-reviewed"
            return _ReviewMatch(pr=known_pr, verdict=verdict)

        matched.sort(key=lambda item: item[0], reverse=True)
        _rank, rev, passes_hit = matched[0]
        pr = rev["pr"]

        valid_hits: list[Finding] = []
        overlap_hit = False
        pass_valid_or_overlap: dict[int, bool] = {}
        for _exact, p_entry in passes_hit:
            pass_num = p_entry[0]
            findings = self.findings_by_pr_pass.get((pr, pass_num), [])
            p_valid = [f for f in findings if f.defect and _finding_touches(f, changed)]
            p_overlap = [
                f
                for f in findings
                if f.disposition == "overlap"
                and f.cls != MISSING_TEST
                and _finding_touches(f, changed)
            ]
            valid_hits.extend(p_valid)
            if p_overlap:
                overlap_hit = True
            pass_valid_or_overlap[pass_num] = bool(p_valid or p_overlap)

        # Multi-pass overlap: a matched later pass marked `overlap` points to a valid finding on
        # an earlier pass of the same PR review touching the same correcting file.
        if not valid_hits and overlap_hit:
            valid_hits = [
                f
                for f in self.findings_by_pr.get(pr, [])
                if f.defect and _finding_touches(f, changed)
            ]

        ordered_passes = sorted(passes_hit, key=lambda item: (not item[0], item[1][0]))
        best_tree = ordered_passes[0][1][1]
        models_read = {
            p_entry[2]
            for _exact, p_entry in passes_hit
            if isinstance(p_entry[2], str) and p_entry[2]
        }

        if valid_hits:
            valid_hits.sort(key=lambda f: (int(f.ident), f.ident))
            primary = valid_hits[0]
            models_reported = {
                p_entry[2]
                for _exact, p_entry in passes_hit
                if isinstance(p_entry[2], str)
                and p_entry[2]
                and pass_valid_or_overlap.get(p_entry[0], False)
            }
            return _ReviewMatch(
                pr=pr,
                verdict="review-reported",
                reviewed_tree=primary.tree or best_tree,
                finding={"pull_request": pr, "finding": int(primary.ident), "class": primary.cls},
                models_read=models_read,
                models_reported=models_reported,
            )

        if _changed_files_truncated(pair):
            return _ReviewMatch(pr=pr, verdict="unknown", reviewed_tree=best_tree)

        return _ReviewMatch(
            pr=pr,
            verdict="review-missed",
            reviewed_tree=best_tree,
            finding=None,
            models_read=models_read,
            models_reported=set(),
        )


def _resolve_display_tests(
    pair: dict,
    review_index: _ReviewIndex | None,
    root: Path | None,
    known: Known | None,
    title_cache: dict[str, dict[str, str]],
) -> list[str]:
    names = list(pair.get("tests_failed") or [])
    if not names or not any(is_digest(n) for n in names):
        return names
    if review_index is not None:
        return review_index.resolve_test_names(pair, names)
    if root is None:
        return names
    refs: list[str] = []
    if pair.get("failed_tree"):
        refs.append(pair["failed_tree"])
    elif pair.get("failed_head"):
        ftree = git_tree_of(root, pair["failed_head"])
        if ftree:
            refs.append(ftree)
    if known is not None and known.commit:
        refs.append(known.commit)
    resolved = list(names)
    for ref in refs:
        if not any(is_digest(n) for n in resolved):
            break
        if ref not in title_cache:
            title_cache[ref] = git_test_titles_in_tree(root, ref)
        mapping = title_cache[ref]
        if mapping:
            resolved = [mapping.get(n, n) if is_digest(n) else n for n in resolved]
    return resolved


def build_pair_report(  # noqa: C901, PLR0912, PLR0913, PLR0915 - windowed pair & review aggregation
    record: Record,
    known: Known | None,
    root: Path | None,
    seen: dict[str, set[str]],
    window,  # noqa: ANN001 - Window
    *,
    where: str | None,
    wanted: set[str] | None,
    check: str | None,
    reviews_status: str,
    runs_status: str = "absent",
) -> PairReport:
    """Aggregate deduplicated pairs in `window` and (when reviews are present) compare catches."""
    has_reviews = reviews_status != "absent"
    has_runs = runs_status != "absent"
    report = PairReport(has_reviews=has_reviews, has_runs=has_runs)

    review_index: _ReviewIndex | None = None
    if has_reviews:
        review_index = _ReviewIndex(record, known, root, seen, window.since, window.until)
        report.findings_passed_by_check = review_index.findings_passed
        report.warnings.extend(review_index.warnings)

    in_scope: list[tuple[datetime, dict]] = []
    # held from the window the collections read, not the report's: a run before it is never read
    since = held_since(record)
    held = held_unpaired(record, since) if since is not None else set()
    for pair in dedupe_pairs(record.pairs).values():
        if pair["id"] in held:
            continue  # a later run may still end it (#4527)
        failed_at = parse_time(pair["failed_at"])
        if failed_at is None or not window.since <= failed_at < window.until:
            continue
        if where is not None:
            if pair["where"] != where:
                continue
        elif pair["where"] not in ALLOWED_WHERE:
            continue
        if not _workflow_in_wanted(pair["workflow"], wanted):
            continue
        if check is not None and pair["check"] != check:
            continue
        in_scope.append((failed_at, pair))

    in_scope.sort(
        key=lambda item: (item[0], str(item[1]["failed_run"]), item[1]["id"]),
        reverse=True,
    )

    by_where_total: Counter = Counter()
    by_where_named: Counter = Counter()
    max_attempt: dict[int, int] = {}
    live_runs: set[int] = set()
    folded_latest: dict[tuple[int, int], bool] = {}
    if check is not None:
        for run_line in record.runs.values():
            rid = run_line["run"]
            live_runs.add(rid)
            att = run_line["attempt"]
            if att > max_attempt.get(rid, 0):
                max_attempt[rid] = att
        for p_line in record.pairs.values():
            if p_line.get("source") != "ci":
                continue
            for rkey, akey in (("failed_run", "failed_attempt"), ("passed_run", "passed_attempt")):
                rid, att = p_line.get(rkey), p_line.get(akey)
                if isinstance(rid, int) and isinstance(att, int) and att > max_attempt.get(rid, 0):
                    max_attempt[rid] = att
        for f_line in record.folds.values():
            if f_line.get("kind") != "folded-check" or f_line.get("check") != check:
                continue
            for ex in f_line.get("examples") or ():
                if (
                    isinstance(ex, (list, tuple))
                    and len(ex) >= 3  # noqa: PLR2004
                    and isinstance(ex[0], int)
                    and isinstance(ex[1], int)
                    and isinstance(ex[2], bool)
                ):
                    folded_latest[(ex[0], ex[1])] = ex[2]
    title_cache: dict[str, dict[str, str]] = {}

    for failed_at_dt, pair in in_scope:
        key = (pair["check"], pair["where"])
        stats = report.by_row.setdefault(
            key,
            RowPairStats(
                findings_passed=(
                    report.findings_passed_by_check[pair["check"]] if has_reviews else None
                ),
                has_reviews=has_reviews,
                has_runs=has_runs,
            ),
        )
        stats.failures += 1
        stats.labels[pair["label"]] += 1
        by_where_total[pair["where"]] += 1
        if pair.get("tests_failed"):
            by_where_named[pair["where"]] += 1

        if pair["source"] == "ci" and isinstance(pair["failed_run"], int):
            report.covered_ci_runs.add(pair["failed_run"])
            passed_dt = parse_time(pair.get("passed_at")) if pair.get("passed_at") else None
            if isinstance(pair.get("pr"), int):
                report.covered_pr_spans.append((pair["where"], pair["pr"], failed_at_dt, passed_dt))
                if pair.get("attempts", 1) > 1 and passed_dt is not None:
                    report.covered_folded_pr_spans.append((pair["where"], failed_at_dt, passed_dt))
            elif pair.get("attempts", 1) > 1 and passed_dt is not None:
                report.covered_non_pr_spans.append((pair["where"], failed_at_dt, passed_dt))
        elif pair["source"] == "local":
            report.covered_local_runs.add(str(pair["failed_run"]))

        match: _ReviewMatch | None = None
        is_catch = pair["label"] in CATCH_LABELS
        if has_reviews and review_index is not None and is_catch:
            match = review_index.match_catch(pair)
            stats.review[match.verdict] += 1
            if match.verdict == "unknown":
                report.review_unreadable += 1
            elif match.verdict in ("review-reported", "review-missed"):
                for model in match.models_read:
                    stats.model_read[model] += 1
                for model in match.models_reported:
                    stats.model_reported[model] += 1

        if check is not None:
            resolved_pr = (
                match.pr
                if match is not None and match.pr is not None
                else (review_index.resolve_pr(pair) if review_index is not None else pair.get("pr"))
            )
            example: dict = {}
            if resolved_pr is not None:
                example["pull_request"] = resolved_pr
            example["run"] = pair["failed_run"]
            example["failed_run"] = pair["failed_run"]
            if pair.get("failed_attempt") is not None:
                example["attempt"] = pair["failed_attempt"]
                failed_run_id = pair["failed_run"]
                folded_key = (
                    (failed_run_id, pair["failed_attempt"])
                    if isinstance(failed_run_id, int)
                    else None
                )
                if (
                    folded_key is not None
                    and failed_run_id not in live_runs
                    and folded_key in folded_latest
                ):
                    example["latest"] = folded_latest[folded_key]
                else:
                    latest_att = (
                        max_attempt.get(failed_run_id, pair["failed_attempt"])
                        if isinstance(failed_run_id, int)
                        else pair["failed_attempt"]
                    )
                    example["latest"] = pair["failed_attempt"] == latest_att
            if pair.get("passed_run") is not None:
                example["passed_run"] = pair["passed_run"]
            example["where"] = pair["where"]
            example["label"] = pair["label"]
            example["attempts"] = pair["attempts"]
            example["failed_at"] = pair["failed_at"]
            if pair.get("passed_at") is not None:
                example["passed_at"] = pair["passed_at"]
            display_tests = _resolve_display_tests(pair, review_index, root, known, title_cache)
            if display_tests:
                example["tests_failed"] = display_tests[:MAX_EXAMPLE_TESTS]
                if len(display_tests) > MAX_EXAMPLE_TESTS:
                    example["tests_failed_more"] = len(display_tests) - MAX_EXAMPLE_TESTS
            if pair.get("tests_passed_later") is not None:
                example["tests_passed_later"] = pair["tests_passed_later"]
            example["facts"] = _clean_facts(pair.get("facts"), pair.get("test_changes"))
            if has_reviews and is_catch and match is not None:
                example["review"] = match.verdict
                if match.reviewed_tree is not None:
                    example["reviewed_tree"] = match.reviewed_tree
                if match.finding is not None:
                    example["finding"] = match.finding
            report.examples.append(example)

    for where_key, total in sorted(by_where_total.items()):
        report.named_tests_share[where_key] = share(by_where_named[where_key], total)

    return report
