"""The decision files at the default branch's tip (`scripts/policy/gate-decisions/`, format 1,
as `scripts/gate-decisions.mjs` writes them and its README describes): a finding settled or
corrected after its pull request, a fix commit's `Found-by:` line corrected, or a check added
for a class in an area. They are read through git from the default branch's tip, never the
working tree, so every branch and machine reads the same ones, and they are not copied into
the record.

An entry is read only when it is what the script writes: its file named by its id, a format
this botcore reads, a kind of that format and the script's stamp (`digest`, sha256 of the
entry without it, its keys sorted). Anything else is left out and named in the warnings. An
entry replaced by another is `superseded`; of the entries about one finding or one commit, the
one nothing replaces stands.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.gate_outcome.checks import default_ref
from botcore.commands.gate_outcome.record import (
    CHANNELS,
    CLASSES,
    DECISIONS,
    DISPOSITIONS,
    NO_CHECK_REASONS,
    PROOF_RESULTS,
    TEST_REQUESTS,
)

FOLDER = "scripts/policy/gate-decisions"
FORMAT = 1  # the newest format this botcore reads
KINDS = ("check-added", "finding", "found-by")
_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)
_FILE_REF = re.compile(r"(.+?)(?::(\d+)(?:-(\d+))?)?", re.ASCII)
_GIT_SECONDS = 30.0


@dataclass
class Entry:
    data: dict
    replaced_by: str | None = None

    @property
    def id(self) -> str:
        return self.data["id"]

    @property
    def kind(self) -> str:
        return self.data["kind"]

    @property
    def day(self) -> date:
        return date.fromisoformat(self.data["date"])

    @property
    def standing(self) -> bool:
        return self.replaced_by is None


@dataclass
class Decisions:
    ref: str | None = None
    commit: str | None = None
    entries: list[Entry] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)  # files left out, with why
    error: str | None = None  # why the folder could not be read

    def findings(self) -> dict[tuple[int, str], Entry]:
        """The standing `finding` entry for each (pull request, finding id)."""
        return {
            (entry.data["target"]["pull_request"], entry.data["target"]["finding"]): entry
            for entry in self.entries
            if entry.kind == "finding" and entry.standing
        }

    def found_by(self) -> dict[str, Entry]:
        """The standing `found-by` entry for each commit."""
        return {
            entry.data["target"]["commit"]: entry
            for entry in self.entries
            if entry.kind == "found-by" and entry.standing
        }


def digest_of(entry: dict) -> str:
    content = {key: value for key, value in entry.items() if key != "digest"}
    text = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def is_date(value: object) -> bool:
    if not isinstance(value, str) or not _DATE.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def file_ref(value: object) -> tuple[str, str | None] | None:
    """`path`, `path:N` or `path:N-M` as (path, lines), or None."""
    match = _FILE_REF.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        return None
    path = match.group(1)
    if path.startswith("/") or re.search(r"[\\\s`:]", path):
        return None
    if any(part in ("", ".", "..") for part in path.split("/")):
        return None
    first, last = match.group(2), match.group(3)
    if first is None:
        return path, None
    if int(first) < 1 or (last is not None and int(last) < int(first)):
        return None
    return path, f"{first}-{last}" if last is not None and last != first else first


def _whole(value: object) -> bool:
    return type(value) is int and value >= 1


def _proof(value: object) -> bool:
    return value is None or (
        isinstance(value, dict)
        and value.get("result") in PROOF_RESULTS
        and (value.get("run") is None or isinstance(value.get("run"), str))
    )


def _text(value: object, most: int = 300) -> bool:
    return isinstance(value, str) and 0 < len(value) <= most and "\n" not in value


def _added(value: object) -> bool:
    if not isinstance(value, dict) or len(value) != 1:
        return False
    if "command" in value:
        return _text(value["command"])
    tests = value.get("tests")
    return isinstance(tests, list) and bool(tests) and all(_repo_path(t) for t in tests)


def _repo_path(value: object) -> bool:
    """gate-decisions.mjs's `isRepoPath`: relative, `/`, no `.`, `..`, space, backtick, colon."""
    if not isinstance(value, str) or not 0 < len(value) <= 400:  # noqa: PLR2004
        return False
    if value.startswith("/") or re.search(r"[\\\s`:]", value):
        return False
    return all(part not in ("", ".", "..") for part in value.split("/"))


def _sets(sets: object) -> bool:  # noqa: C901, PLR0911 - one check per key
    if not isinstance(sets, dict):
        return False
    if sets.get("class") not in (*CLASSES, *TEST_REQUESTS):
        return False
    if sets.get("disposition") not in DISPOSITIONS:
        return False
    decision = sets.get("decision")
    if decision is not None and decision not in DECISIONS:
        return False
    if decision == "no-check" and sets.get("reason") not in NO_CHECK_REASONS:
        return False
    if decision == "deferred" and not _whole(sets.get("issue")):
        return False
    if decision == "check-added" and not _added(sets.get("added")):
        return False
    if "reason" in sets and not _text(sets["reason"]):
        return False
    if "covered_by" in sets and not _text(sets["covered_by"]):
        return False
    return _proof(sets.get("proof"))


def _line(value: object) -> bool:
    """A corrected `Found-by:` line: its channel, class and issue."""
    return (
        isinstance(value, dict)
        and value.get("channel") in CHANNELS
        and value.get("class") in CLASSES
        and (value.get("issue") is None or _whole(value.get("issue")))
    )


def _example(value: object) -> bool:
    if not isinstance(value, dict) or not _proof(value.get("proof")):
        return False
    hexes = r"[0-9a-f]{40}|[0-9a-f]{64}"
    if "issue" in value:
        commit = value.get("commit")
        return (
            _whole(value["issue"]) and isinstance(commit, str) and bool(re.fullmatch(hexes, commit))
        )
    tree = value.get("tree")
    finding = value.get("finding")
    return (
        _whole(value.get("pull_request"))
        and isinstance(finding, str)
        and re.fullmatch(r"[1-9][0-9]{0,5}", finding) is not None
        and (tree is None or (isinstance(tree, str) and re.fullmatch(hexes, tree) is not None))
    )


def _target(kind: str, target: object, data: dict) -> bool:  # noqa: PLR0911 - one per kind
    if not isinstance(target, dict):
        return False
    if kind == "finding":
        finding = target.get("finding")
        return (
            _whole(target.get("pull_request"))
            and isinstance(finding, str)
            and re.fullmatch(r"[1-9][0-9]{0,5}", finding) is not None
            and _sets(data.get("sets"))
        )
    if kind == "found-by":
        commit = target.get("commit")
        lines = data.get("lines")
        return (
            isinstance(commit, str)
            and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit) is not None
            and isinstance(lines, list)
            and all(map(_line, lines))
        )
    examples = data.get("examples")
    return (
        target.get("class") in CLASSES
        and isinstance(target.get("area"), str)
        and _added(data.get("added"))
        and isinstance(examples, list)
        and bool(examples)
        and all(map(_example, examples))
    )


def problem(name: str, entry: object) -> str | None:  # noqa: PLR0911 - one check per rule
    """Why a decision file is left out, or None."""
    if not isinstance(entry, dict):
        return "it is not a JSON object"
    fmt = entry.get("format")
    if type(fmt) is not int or fmt < 1:
        return "it has no format"
    if fmt > FORMAT:
        return f"its format {fmt} is newer than this botcore reads ({FORMAT})"
    ident = entry.get("id")
    if not isinstance(ident, str) or not _ID.fullmatch(ident) or name != f"{ident}.json":
        return "its id does not name its file"
    if entry.get("kind") not in KINDS:
        return f"its kind is not one of {', '.join(KINDS)}"
    if not is_date(entry.get("date")) or not is_date(entry.get("look_again")):
        return "its date or look_again is not a day"
    files = entry.get("files")
    if not isinstance(files, list) or any(file_ref(one) is None for one in files):
        return "its files are not repository paths"
    if entry.get("replaces") is not None and not isinstance(entry.get("replaces"), str):
        return "its replaces is not an id"
    if not _target(entry["kind"], entry.get("target"), entry):
        return "its target or its kind's fields are not as format 1 writes them"
    if entry.get("digest") != digest_of(entry):
        return "its digest is not the script's stamp: written or edited by hand"
    return None


def read_decisions(root: Path) -> Decisions:
    """The decision files at the default branch's tip of the checkout at `root`."""
    found = default_ref(root)
    if found is None:
        return Decisions(error="the checkout has no default branch (origin's HEAD, origin/main "
                         "or main)")  # fmt: skip
    ref, commit = found
    out = Decisions(ref=ref, commit=commit)
    try:
        listed = git_out(root, "ls-tree", "-z", "--full-tree", "--name-only", commit, "--",
                         f"{FOLDER}/", timeout=_GIT_SECONDS)  # fmt: skip
    except GitError as exc:
        out.error = f"{FOLDER} at {ref} could not be listed: {exc}"
        return out
    for path in sorted(p for p in listed.split("\0") if p):
        name = path.rsplit("/", 1)[-1]
        if not name.endswith(".json") or name.startswith("."):
            continue  # the README, a system's dotfile
        try:
            text = git_out(root, "show", f"{commit}:{path}", timeout=_GIT_SECONDS)
            entry = json.loads(text)
        except (GitError, ValueError):
            out.skipped.append(f"{name}: it could not be read as JSON")
            continue
        why = problem(name, entry)
        if why:
            out.skipped.append(f"{name}: {why}")
            continue
        out.entries.append(Entry(entry))
    ids = {entry.id: entry for entry in out.entries}
    for entry in out.entries:
        replaced = entry.data.get("replaces")
        if replaced in ids and ids[replaced].kind == entry.kind:
            ids[replaced].replaced_by = entry.id
    return out
