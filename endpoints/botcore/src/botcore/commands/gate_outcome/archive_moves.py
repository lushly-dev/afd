"""Archive moves git proves, for `gate-outcome-report`'s `undecided` list (lushly-dev/afd#5423).

Mirrors `proveArchivedScenarioMove` in `scripts/gate-decisions-base.mjs` (#4961): dropping an
archived feature's `docs/features/active/<name>/scenarios/**` path filter from `pull_request`
and `push` narrows nothing only when git proves every file the old folder tracked moved
unchanged, one for one, to `docs/features/complete/<name>/scenarios/` under a filter that still
selects it on both events. The report reads landed commits, so `head` is the landing commit and
`base` its first parent; there is no index to read, so the guard's index checks have no
counterpart here. Missing history (a shallow repository included, whose boundary hides earlier
removals), a partial or split move, a changed file, narrowed coverage or any git failure leaves
the removal undecided, with the reason.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.gate_outcome.checks import path_matches

_GIT_SECONDS = 30.0
# The one glob shape a proved move can drop: a single, literal feature's active scenarios.
_ARCHIVED_SCENARIOS = re.compile(r"docs/features/active/([a-z0-9][a-z0-9._-]*)/scenarios/\*\*")
# Both events must drop the old glob and cover every moved file.
ARCHIVE_MOVE_EVENTS = ("pull_request", "push")
# GitHub filter syntax `path_matches` does not model (`?`, `+`, ranges, escapes): never proved.
_UNMODELED = re.compile(r"[?+\[\]\\]")
# A name the proof cannot compare: a control character, a line separator, or a byte that was not
# UTF-8 (Node reads it as U+FFFD; `git_out` keeps it as a lone surrogate).
_UNREADABLE_CATEGORIES = frozenset({"Cc", "Zl", "Zp", "Cs"})


class _Filter(Protocol):
    @property
    def paths(self) -> list[str] | None: ...
    @property
    def paths_ignore(self) -> list[str] | None: ...


class _Workflow(Protocol):
    @property
    def events(self) -> frozenset[str]: ...
    @property
    def filters(self) -> Mapping[str, _Filter]: ...


@dataclass(frozen=True)
class MoveProof:
    """One archived glob's proof: `proved`, or the `reason` it is not."""

    proved: bool
    reason: str = ""
    moves: tuple[tuple[str, str], ...] = ()


class _Refused(Exception):
    pass


def _unreadable(path: str) -> bool:
    return any(ch == "\ufffd" or unicodedata.category(ch) in _UNREADABLE_CATEGORIES for ch in path)


def _git(root: Path, *args: str) -> str:
    return git_out(root, *args, timeout=_GIT_SECONDS)


def _tracked_under(root: Path, rev: str, folder: str) -> dict[str, str]:
    """Every tracked file under `folder` at `rev`, each as `<mode> <object>`. A name the proof
    cannot compare raises, which refuses the proof as Node's does."""
    entries: dict[str, str] = {}
    raw = _git(root, "ls-tree", "-r", "-z", "--full-tree", rev, "--", folder)
    for record in filter(None, raw.split("\0")):
        meta, _tab, path = record.partition("\t")
        if _unreadable(path):
            raise ValueError(f"a file name under {folder} cannot be compared")
        mode, _kind, obj = meta.split(" ")
        entries[path] = f"{mode} {obj}"
    return entries


def _check_events(pattern: str, before: _Workflow, after: _Workflow) -> str | None:
    for event in ARCHIVE_MOVE_EVENTS:
        if event not in before.events or event not in after.events:
            return f"{event} is not a trigger before and after"
        was_filter = before.filters.get(event)
        now_filter = after.filters.get(event)
        was = was_filter.paths if was_filter else None
        now = now_filter.paths if now_filter else None
        if not was or pattern not in was:
            return f"{event} did not list it"
        if now is None:
            return f"{event} has no paths list after"
        if pattern in now:
            return f"{event} still lists it"
        if now_filter is not None and now_filter.paths_ignore is not None:
            return f"{event} also has paths-ignore"
        unmodeled = next((one for one in now if _UNMODELED.search(one)), None)
        if unmodeled is not None:
            return f"{event}.paths uses syntax this proof does not model: {unmodeled}"
    return None


def _move_source(root: Path, base: str, old_dir: str) -> tuple[str, str | None, dict[str, str]]:
    """The revision holding the old folder just before the move, the move commit when an
    earlier base commit made it (else None: the move lands with `head`), and its files."""
    sources = _tracked_under(root, base, old_dir)
    if sources:
        return base, None, sources
    line = _git(root, "log", "-1", "--format=%H%x00%P", base, "--", old_dir).strip()
    if not line:
        raise _Refused(f"no commit on the base touched {old_dir}")
    commit, _sep, parents = line.partition("\0")
    parent_list = parents.split()
    if len(parent_list) != 1:
        raise _Refused(f"the move commit {commit[:8]} has no single parent")
    _git(root, "cat-file", "-e", f"{parent_list[0]}^{{commit}}")
    sources = _tracked_under(root, parent_list[0], old_dir)
    if not sources:
        raise _Refused(f"{old_dir} held no tracked file before the move")
    if _tracked_under(root, commit, old_dir):
        raise _Refused(f"{old_dir} still held files after {commit[:8]}")
    return parent_list[0], commit, sources


def _earlier_removals(root: Path, base: str, old_dir: str) -> list[str]:
    # A merge's own removals count too; `--diff-merges` brings a patch, so print names only and
    # read the marked commit lines.
    raw = _git(
        root,
        "log",
        "--format=commit %H",
        "--name-only",
        "--diff-filter=D",
        "--diff-merges=first-parent",
        "--no-renames",
        base,
        "--",
        old_dir,
    )
    return [line[len("commit ") :] for line in raw.splitlines() if line.startswith("commit ")]


def prove_archived_scenario_move(  # noqa: PLR0913 - the proof's own inputs, as in Node
    root: Path,
    *,
    base: str,
    head: str,
    pattern: str,
    before: _Workflow,
    after: _Workflow,
) -> MoveProof:
    """Whether git proves that dropping `pattern` between `base` and `head` narrows nothing."""
    shape = _ARCHIVED_SCENARIOS.fullmatch(pattern)
    if shape is None:
        return MoveProof(False, "only a literal docs/features/active/<name>/scenarios/** glob")
    old_dir = f"docs/features/active/{shape[1]}/scenarios"
    new_dir = f"docs/features/complete/{shape[1]}/scenarios"
    refused = _check_events(pattern, before, after)
    if refused is not None:
        return MoveProof(False, refused)
    try:
        left = next(iter(_tracked_under(root, head, old_dir)), None)
        if left is not None:
            return MoveProof(False, f"{left} is still tracked under the old path at {head}")
        source, move_commit, sources = _move_source(root, base, old_dir)
        destination = move_commit or head
        allowed = [] if move_commit is None else [move_commit]
        # A shallow boundary reads as a root commit and can hide a deletion (#5428).
        if _git(root, "rev-parse", "--is-shallow-repository").strip() != "false":
            return MoveProof(
                False, f"the history is shallow, so earlier removals from {old_dir} cannot be read"
            )
        if any(sha not in allowed for sha in _earlier_removals(root, base, old_dir)):
            return MoveProof(
                False, f"an earlier commit removed files from {old_dir}, so the move is not whole"
            )
        earlier = next(iter(_tracked_under(root, source, new_dir)), None)
        if earlier is not None:
            return MoveProof(
                False, f"{earlier} already held a place under complete/ before the move"
            )
        landed = _tracked_under(root, destination, new_dir)
        at_head = _tracked_under(root, head, new_dir)
        moves: list[tuple[str, str]] = []
        for src, entry in sources.items():
            to = f"{new_dir}/{src[len(old_dir) + 1 :]}"
            if to not in landed:
                return MoveProof(False, f"{src} has no destination at {to}")
            if landed[to] != entry:
                return MoveProof(False, f"{to} changed mode or content in the move")
            if to not in at_head:
                return MoveProof(False, f"{to} is no longer tracked at {head}")
            for event in ARCHIVE_MOVE_EVENTS:
                if not path_matches(to, after.filters[event].paths or []):
                    return MoveProof(False, f"{event}.paths does not cover {to}")
            moves.append((src, to))
        return MoveProof(True, moves=tuple(moves))
    except _Refused as exc:
        return MoveProof(False, str(exc))
    except (GitError, ValueError) as exc:
        first = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
        return MoveProof(False, f"git could not read the move ({first})")


def archived_move_proofs(
    root: Path, *, base: str, head: str, before: _Workflow, after: _Workflow
) -> dict[str, MoveProof]:
    """The archived globs `after` drops from `before`, each with its own proof. A glob absent
    from the result was never a candidate, and no git command runs when there is none."""
    results: dict[str, MoveProof] = {}
    for event in ARCHIVE_MOVE_EVENTS:
        was = before.filters.get(event)
        now = after.filters.get(event)
        for pattern in (was.paths if was else None) or []:
            if pattern in results or not _ARCHIVED_SCENARIOS.fullmatch(pattern):
                continue
            if now is not None and now.paths is not None and pattern in now.paths:
                continue
            results[pattern] = prove_archived_scenario_move(
                root, base=base, head=head, pattern=pattern, before=before, after=after
            )
    return results
