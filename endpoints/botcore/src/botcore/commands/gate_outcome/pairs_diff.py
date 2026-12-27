"""Changed-file diff facts, test-weakening detection, and failure-to-pass classification for
`gate-outcome-collect` pairs (Phase 3 of the test-effectiveness plan, lushly-dev/afd#3488).

All diffs and patches are inspected in memory only to produce counts, repo-relative paths, and
fixed-enum weakening kinds (`deleted`, `skipped`, `loosened`). No command output, diff hunk,
or file content is ever returned or written to the record.
"""

from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.disk.steps import command
from botcore.commands.gate_outcome.block import path_problem
from botcore.commands.gate_outcome.evidence import digest_text
from botcore.commands.gate_outcome.github import GitHub, NotFound, SourceUnreadable
from botcore.commands.gate_outcome.units import is_record, named_test, rust_test_lines

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

    from botcore.commands.gate_outcome.checks import Known

PAIR_LABELS = (
    "confirmed-catch",
    "likely-catch",
    "tests-changed",
    "tests-weakened",
    "repeat-passed",
    "base-moved",
    "mixed",
    "unresolved",
    "superseded",
    "skipped",
)
TEST_CHANGE_KINDS = ("deleted", "skipped", "loosened")
MAX_CHANGED_FILES = 100
GITHUB_COMPARE_FILE_CAP = 300

_DEPENDENCY_FILES = frozenset(
    {
        "package.json",
        "pnpm-lock.yaml",
        "package-lock.json",
        "yarn.lock",
        "pnpm-workspace.yaml",
        "pyproject.toml",
        "uv.lock",
        "poetry.lock",
        "setup.cfg",
        "setup.py",
        "cargo.toml",
        "cargo.lock",
        "go.mod",
        "go.sum",
        ".nvmrc",
        ".python-version",
        "rust-toolchain.toml",
    }
)
_OTHER_EXTENSIONS = (
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".svg",
    ".ico",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".pdf",
)
_OTHER_NAMES = frozenset(
    {
        ".gitignore",
        ".gitattributes",
        ".editorconfig",
        "license",
        "license.md",
        "license.txt",
    }
)
_REQUIREMENTS = re.compile(r"^requirements[^/]*\.txt$", re.IGNORECASE)

# Extract test file path from failing test names produced by `botcore.failures.failing_tests`.
_PYTEST_PATH = re.compile(r"^([^\s:]+\.py)(?:::|$)")
_VITEST_PATH = re.compile(r"^([^\s>]+\.[cm]?[jt]sx?)\b")
_NODE_PATH = re.compile(r"^([^\s:]+\.[cm]?js):\d+:\d+:")
_PLAYWRIGHT_PATH = re.compile(r"^\[[^\]]+\]\s+›\s+([^\s:]+\.[cm]?[jt]sx?):\d+:\d+\s+›")
_CARGO_PATH = re.compile(r"^\S+\s+([^\s:]+\.rs):")

# Patterns for in-memory test-weakening detection on unified diff hunks of test files.
_TEST_DEF = re.compile(
    r"^\s*(?:(?:async\s+)?def\s+test_\w+\s*\(|"
    r"(?:it|test)\s*\(|"
    r"#\[(?:tokio::)?test\b|"
    r"TEST(?:_F|_P|_CASE)?\s*\(|"
    r"SUBCASE\s*\()"
)
_SKIP_MARK = re.compile(
    r"\b(?:it|test|describe)\.(?:skip|todo)\s*\(|"
    r"\b(?:xit|xtest|xdescribe)\s*\(|"
    r"@pytest\.mark\.skip(?:if)?\b|"
    r"\bpytest\.skip\s*\(|"
    r"@unittest\.skip(?:If|Unless)?\b|"
    r"#\[ignore\b"
)
_ASSERT_LINE = re.compile(
    r"\b(?:expect|assert_eq!|assert_ne!|assert!|pytest\.raises|"
    r"CHECK|REQUIRE|CHECK_EQ|REQUIRE_EQ|CHECK_NE|REQUIRE_NE)\s*\(|"
    r"\bassert\s+(?!True\b)|"
    r"\bassert\.\w+\s*\("
)
_EXACT_MATCHER = re.compile(
    r"\.(?:toEqual|toStrictEqual|toBe|toMatchObject|toContainEqual|toHaveLength)\s*\(|"
    r"\bassert(?:Equal|DictEqual|ListEqual)\s*\(|"
    r"\bassert_eq!\s*\(|"
    r"\b(?:CHECK_EQ|REQUIRE_EQ)\s*\(|"
    r"\bassert\s+[^=\n]+=="
)
_LOOSE_MATCHER = re.compile(
    r"\.(?:toBeTruthy|toBeDefined|toBeFalsy|toBeNull|toBeUndefined|anything)\s*\(|"
    r"\bassert\s+\S+\s+is\s+not\s+None\b|"
    r"\bassert\s+bool\s*\("
)
_TRIVIAL_ASSERT = re.compile(
    r"^\s*(?:assert\s+True\b|expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\))"
)
_HUNK_HEADER = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_RUST_TEST_SIGNAL = re.compile(r"#\[cfg\(\s*[^)]*\btest\b|#\[(?:tokio::)?test\b|#\[ignore\b")
_GIT_TIMEOUT = 15.0


@dataclass
class DiffFacts:
    """Computed diff facts between a failed state and a passing state."""

    source: int | None = None
    tests: int | None = None
    new_tests: int | None = None
    dependencies: int | None = None
    other: int | None = None
    covered_source_changed: bool | None = None
    failed_tests_untouched: bool | None = None
    test_changes: list[str] = field(default_factory=list)
    changed_files: list[str] = field(default_factory=list)
    diff_status: str = "unavailable"  # "same", "read", or "unavailable"


def normalize_repo_path(path: str) -> str:
    """Normalize separators and strip only literal `./` prefixes (preserving leading `.` on
    dotfiles like `.github/workflows/ci.yml`, `.nvmrc`, and `.gitignore`)."""
    norm = path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def classify_file(path: str) -> str:
    """Classify a repo-relative path into `dependencies`, `tests`, `other`, or `source`."""
    norm = normalize_repo_path(path)
    parts = norm.split("/")
    name = parts[-1].lower()
    if name in _DEPENDENCY_FILES or _REQUIREMENTS.fullmatch(name):
        return "dependencies"
    if named_test(norm):
        return "tests"
    if (
        is_record(norm)
        or parts[0] in (".github", ".vscode")
        or name in _OTHER_NAMES
        or name.endswith(_OTHER_EXTENSIONS)
    ):
        return "other"
    return "source"


def extract_test_file(test_name: str) -> str | None:
    """Extract a test file path from a `failing_tests` entry, or None when it names no file."""
    for pattern in (_PLAYWRIGHT_PATH, _PYTEST_PATH, _NODE_PATH, _VITEST_PATH, _CARGO_PATH):
        match = pattern.match(test_name)
        if match:
            return normalize_repo_path(match.group(1))
    return None


def _path_matches_extracted(changed_path: str, extracted: str) -> bool:
    norm = normalize_repo_path(changed_path)
    return norm == extracted or norm.endswith("/" + extracted)


def check_failed_tests_untouched(
    tests_failed: list[str],
    touched_non_added_paths: list[str],
    touched_existing_test_paths: list[str],
) -> bool | None:
    """Whether none of the failing tests' files changed between the failure and the pass.

    `touched_non_added_paths` includes EVERY modified, deleted, or renamed path (including
    modified branch-new tests, modified `.rs` files, and `previous_filename` on renames) so
    modifying a named failing test file is always caught regardless of category counters.
    Returns None when `tests_failed` is empty.
    """
    if not tests_failed:
        return None
    for name in tests_failed:
        extracted = extract_test_file(name)
        if extracted is None:
            if touched_existing_test_paths:
                return False
            continue
        if any(_path_matches_extracted(path, extracted) for path in touched_non_added_paths):
            return False
    return True


def _detect_one_file_weakening(patch: str) -> set[str]:
    found: set[str] = set()
    removed_defs = 0
    added_defs = 0
    removed_skips = 0
    added_skips = 0
    removed_asserts = 0
    added_asserts = 0
    removed_exact = 0
    added_loose = 0
    trivial_added = False
    for line in patch.splitlines():
        if line.startswith(("+++", "---", "@@", "diff --git ")):
            continue
        if line.startswith("-"):
            body = line[1:]
            if _TEST_DEF.search(body):
                removed_defs += 1
            if _SKIP_MARK.search(body):
                removed_skips += 1
            if _ASSERT_LINE.search(body):
                removed_asserts += 1
            if _EXACT_MATCHER.search(body):
                removed_exact += 1
        elif line.startswith("+"):
            body = line[1:]
            if _TEST_DEF.search(body):
                added_defs += 1
            if _SKIP_MARK.search(body):
                added_skips += 1
            if _ASSERT_LINE.search(body):
                added_asserts += 1
            if _LOOSE_MATCHER.search(body):
                added_loose += 1
            if _TRIVIAL_ASSERT.search(body):
                trivial_added = True
    if removed_defs > added_defs:
        found.add("deleted")
    if added_skips > removed_skips:
        found.add("skipped")
    if (
        removed_asserts > added_asserts
        or (trivial_added and removed_asserts > 0)
        or (removed_exact > 0 and added_loose > 0)
    ):
        found.add("loosened")
    return found


def _unquote_git_path(raw: str) -> str:
    """Decode a git C-quoted path if wrapped in double quotes, else return it unchanged."""
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':  # noqa: PLR2004
        out = bytearray()
        inner = raw[1:-1]
        idx = 0
        escapes = {
            "a": 7,
            "b": 8,
            "t": 9,
            "n": 10,
            "v": 11,
            "f": 12,
            "r": 13,
            '"': ord('"'),
            "\\": ord("\\"),
        }
        while idx < len(inner):
            ch = inner[idx]
            if ch == "\\" and idx + 1 < len(inner):
                nxt = inner[idx + 1]
                if nxt in escapes:
                    out.append(escapes[nxt])
                    idx += 2
                    continue
                if idx + 3 < len(inner) and all(c in "01234567" for c in inner[idx + 1 : idx + 4]):
                    out.append(int(inner[idx + 1 : idx + 4], 8))
                    idx += 4
                    continue
            out.extend(ch.encode("utf-8"))
            idx += 1
        return out.decode("utf-8", errors="replace")
    return raw


def _parse_diff_git_b_path(line: str) -> str:
    """Extract the destination path from a `diff --git <a_path> <b_path>` header line."""
    rest = line[len("diff --git ") :]
    if len(rest) >= 5 and len(rest) % 2 == 1:  # noqa: PLR2004
        mid = len(rest) // 2
        if (
            rest[mid] == " "
            and rest.startswith("a/")
            and rest[mid + 1 :].startswith("b/")
            and rest[2:mid] == rest[mid + 3 :]
        ):
            return normalize_repo_path(rest[2:mid])
    if rest.endswith('"'):
        pos = len(rest) - 2
        while pos >= 0:
            if rest[pos] == '"':
                slashes = 0
                scan = pos - 1
                while scan >= 0 and rest[scan] == "\\":
                    slashes += 1
                    scan -= 1
                if slashes % 2 == 0:
                    return normalize_repo_path(_unquote_git_path(rest[pos:]).removeprefix("b/"))
            pos -= 1
    _, sep, after = rest.rpartition(" b/")
    if sep:
        return normalize_repo_path(after)
    parts = line.split(" ")
    raw_b = parts[-1] if len(parts) >= 4 else ""  # noqa: PLR2004
    return normalize_repo_path(raw_b.removeprefix("b/"))


def split_unified_diff_by_file(diff_text: str) -> list[tuple[str, str]]:
    """Split a multi-file `git diff` into `(path, file_patch)` pairs."""
    chunks: list[tuple[str, str]] = []
    current_path: str | None = None
    in_header = False
    buf: list[str] = []
    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            if current_path is not None:
                chunks.append((current_path, "\n".join(buf)))
            current_path = _parse_diff_git_b_path(line)
            in_header = True
            buf = [line]
        elif current_path is not None:
            if in_header:
                if line.startswith("@@ "):
                    in_header = False
                elif line.startswith("rename to "):
                    current_path = normalize_repo_path(_unquote_git_path(line[10:]))
                elif line.startswith("copy to "):
                    current_path = normalize_repo_path(_unquote_git_path(line[8:]))
                elif line.startswith("+++ "):
                    target = line[4:].rstrip("\t")
                    if target != "/dev/null":
                        current_path = normalize_repo_path(
                            _unquote_git_path(target).removeprefix("b/")
                        )
            buf.append(line)
    if current_path is not None:
        chunks.append((current_path, "\n".join(buf)))
    return chunks


def detect_test_weakening(patches: list[str], removed_test_files: int = 0) -> list[str]:
    """Detect `deleted`, `skipped`, and `loosened` test changes per test-file patch in memory.

    Evaluates each file's patch independently so adding tests/assertions in another file never
    masks deletions or loosening in a failing test file.
    """
    found: set[str] = set()
    if removed_test_files > 0:
        found.add("deleted")
    for patch in patches:
        if any(line.startswith("diff --git ") for line in patch.splitlines()):
            for _path, file_patch in split_unified_diff_by_file(patch):
                found.update(_detect_one_file_weakening(file_patch))
        else:
            found.update(_detect_one_file_weakening(patch))
    return [kind for kind in TEST_CHANGE_KINDS if kind in found]


def _changed_line_ranges(patch: str) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
    """Old and new `(first, last)` 1-based line spans touched by a unified diff patch."""
    old_spans: list[tuple[int, int]] = []
    new_spans: list[tuple[int, int]] = []
    for line in patch.splitlines():
        match = _HUNK_HEADER.match(line)
        if not match:
            continue
        old_start = int(match.group(1))
        old_count = int(match.group(2)) if match.group(2) is not None else 1
        new_start = int(match.group(3))
        new_count = int(match.group(4)) if match.group(4) is not None else 1
        if old_count > 0:
            old_spans.append((old_start, old_start + old_count - 1))
        if new_count > 0:
            new_spans.append((new_start, new_start + new_count - 1))
    return old_spans, new_spans


def _spans_in(touched: list[tuple[int, int]], allowed: list[tuple[int, int]]) -> bool:
    if not touched:
        return True
    if not allowed:
        return False
    return all(any(a <= s and e <= b for a, b in allowed) for s, e in touched)


def _spans_overlap(touched: list[tuple[int, int]], allowed: list[tuple[int, int]]) -> bool:
    return any(not (e < a or s > b) for s, e in touched for a, b in allowed)


def _rust_test_classification(
    patch: str, old_text: str | None, new_text: str | None
) -> tuple[bool, bool]:
    """For a `.rs` file diff, return `(touched_test_module, test_module_only)`."""
    old_changed, new_changed = _changed_line_ranges(patch)
    if old_text is not None or new_text is not None:
        old_mods = rust_test_lines(old_text) if old_text is not None else []
        new_mods = rust_test_lines(new_text) if new_text is not None else []
        touched = _spans_overlap(old_changed, old_mods) or _spans_overlap(new_changed, new_mods)
        if not touched:
            return False, False
        only = _spans_in(old_changed, old_mods) and _spans_in(new_changed, new_mods)
        return True, only
    # Remote patch without full blob: detect inline Rust test signals in the patch text.
    if _RUST_TEST_SIGNAL.search(patch) or any(
        _TEST_DEF.search(line[1:]) or _SKIP_MARK.search(line[1:])
        for line in patch.splitlines()
        if line.startswith(("+", "-")) and not line.startswith(("+++", "---"))
    ):
        return True, False
    return False, False


def _git_env() -> dict[str, str]:
    """The environment for git here: a commit another machine recorded is often missing, and in
    a partial clone git would fetch each missing object from its promisor remote, one request at
    a time, sending the commit ids out. Pairing only asks whether this checkout holds them.

    `GIT_NO_LAZY_FETCH` stops that from git 2.44. An older git ignores it and starts the fetch,
    which then fails at once: `GIT_ALLOW_PROTOCOL` names no real transport, and git refuses
    any transport it does not list, whatever a `protocol.*.allow` setting says. The fetch git
    starts inherits it (lushly-dev/afd#4643)."""
    return {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "none"}


def _git_run(root: Path, args: list[str]) -> str | None:
    try:
        with command("running git in", root, _GIT_TIMEOUT):
            done = subprocess.run(  # noqa: S603 - fixed git executable with repo-local refs
                ["git", *args],
                cwd=root,
                env=_git_env(),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=_GIT_TIMEOUT,
                check=False,
            )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout if done.returncode == 0 else None


def git_has_object(root: Path, sha: str | None) -> bool:
    if not sha:
        return False
    return _git_run(root, ["cat-file", "-e", f"{sha}^{{object}}"]) is not None


def git_tree_of(root: Path, commit: str | None) -> str | None:
    if not commit:
        return None
    out = _git_run(root, ["rev-parse", "--verify", f"{commit}^{{tree}}"])
    return out.strip() if out and len(out.strip()) in (40, 64) else None  # noqa: PLR2004


_HEX_SHA = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_TEST_TITLE_LITERAL = re.compile(r"""\b(?:test|it)\s*\(\s*(['"])([^'"\n\r]{1,120})\1""")


def git_diff_tree_paths(root: Path, left_tree: str, right_tree: str) -> list[str] | None:
    """Normalized repo-relative paths differing between two git trees, or None if unreadable."""
    if left_tree == right_tree:
        return []
    if not (git_has_object(root, left_tree) and git_has_object(root, right_tree)):
        return None
    out = _git_run(root, ["diff-tree", "-r", "--name-only", "-z", left_tree, right_tree])
    if out is None:
        return None
    return [normalize_repo_path(p) for p in out.split("\x00") if p]


def git_commit_trees(root: Path, extra_commits: set[str] | None = None) -> dict[str, set[str]]:
    """Map git tree SHAs to commit SHAs in `root` using bounded batch git calls."""
    tree_to_commits: dict[str, set[str]] = {}
    seen_commits: set[str] = set()

    def _consume(text: str | None) -> None:
        if not text:
            return
        for raw in text.splitlines():
            parts = raw.split()
            if len(parts) == 2 and _HEX_SHA.fullmatch(parts[0]) and _HEX_SHA.fullmatch(parts[1]):  # noqa: PLR2004
                commit_sha, tree_sha = parts
                seen_commits.add(commit_sha)
                tree_to_commits.setdefault(tree_sha, set()).add(commit_sha)

    _consume(_git_run(root, ["log", "--all", "--format=%H %T"]))
    pending = sorted(
        sha for sha in (extra_commits or ()) if sha not in seen_commits and _HEX_SHA.fullmatch(sha)
    )
    for start in range(0, len(pending), 200):
        chunk = pending[start : start + 200]
        _consume(_git_run(root, ["log", "--no-walk=unsorted", "--ignore-missing", "--format=%H %T",
                                 *chunk]))  # fmt: skip
    return tree_to_commits


def git_branch_trees(
    root: Path, base: str | None, head: str | None, *, limit: int = 50
) -> list[str]:
    """Return tree SHAs of commits on `base..head` (strictly excluding `base` and its ancestors),
    bounded to `limit` commits. Returns `[]` if either ref is absent locally."""
    if not base or not head or base == head:
        return []
    if not (_HEX_SHA.fullmatch(base) and _HEX_SHA.fullmatch(head)):
        return []
    if not (git_has_object(root, base) and git_has_object(root, head)):
        return []
    out = _git_run(root, ["log", f"-n{limit}", "--format=%T", f"{base}..{head}"])
    if not out:
        return []
    return [sha for sha in out.splitlines() if _HEX_SHA.fullmatch(sha)]


_TEST_TITLE_GREP_ERE = r"""(^|[^A-Za-z0-9_])(test|it)[[:space:]]*\([[:space:]]*['"]"""
_TEST_TITLE_PATHSPECS = (
    ":(glob)**/*.test.*",
    ":(glob)**/*.spec.*",
    ":(glob)**/*_test.*",
    ":(glob)**/tests/**/*.[cm][jt]s",
    ":(glob)**/tests/**/*.[jt]s",
    ":(glob)**/tests/**/*.[jt]sx",
    ":(glob)**/test/**/*.[cm][jt]s",
    ":(glob)**/test/**/*.[jt]s",
    ":(glob)**/test/**/*.[jt]sx",
    ":(glob)**/__tests__/**/*",
)


def git_test_titles_in_tree(root: Path, tree_ref: str) -> dict[str, str]:
    """Map `digest:<16hex>` -> literal `test('...')`/`it('...')` titles defined in test files of
    `tree_ref`. Reads only trusted repository tree objects via git, never logs or shared records."""
    if not tree_ref or not git_has_object(root, tree_ref):
        return {}
    out = _git_run(
        root,
        ["grep", "-h", "-E", _TEST_TITLE_GREP_ERE, tree_ref, "--", *_TEST_TITLE_PATHSPECS],
    )
    if not out:
        return {}
    resolved: dict[str, str] = {}
    for match in _TEST_TITLE_LITERAL.finditer(out):
        title = match.group(2).strip()
        if title:
            resolved.setdefault(digest_text(title), title)
    return resolved


_ANCESTRY_TIMEOUT = 90.0


def head_ancestry(root: Path, heads: Iterable[str]) -> Callable[[str, str], bool | None] | None:
    """Answer `git_is_ancestor` for every pair of `heads` from two git processes, not up to
    three per pair: one `cat-file --batch-check` for which heads `root` holds, one
    `rev-list --parents` over the history they reach. The answer is None for a head `root`
    does not hold, as `git_is_ancestor` gives. None when git cannot give the history, and the
    caller asks pair by pair."""
    wanted = sorted({head for head in heads if head})
    if not wanted:
        return None
    try:
        with command("running git in", root, _ANCESTRY_TIMEOUT):
            checked = subprocess.run(  # noqa: S603 - fixed git executable, object names on stdin
                ["git", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
                cwd=root, env=_git_env(), input="".join(f"{head}^{{commit}}\n" for head in wanted),
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=_ANCESTRY_TIMEOUT, check=False,
            )  # fmt: skip
    except (OSError, subprocess.TimeoutExpired):
        return None
    answers = checked.stdout.splitlines()
    if checked.returncode != 0 or len(answers) != len(wanted):
        return None
    full: dict[str, str] = {}  # a head as named -> the commit it names, for heads root holds
    for head, answer in zip(wanted, answers, strict=True):
        name, _, kind = answer.partition(" ")
        if kind == "commit":
            full[head] = name
    if not full:
        return lambda earlier, later: True if earlier == later else None
    commits = sorted(set(full.values()))
    try:
        with command("running git in", root, _ANCESTRY_TIMEOUT):
            walked = subprocess.run(  # noqa: S603 - fixed git executable with commit ids we read
                ["git", "rev-list", "--parents", "--topo-order", "--reverse", *commits],
                cwd=root, env=_git_env(), capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=_ANCESTRY_TIMEOUT, check=False,
            )  # fmt: skip
    except (OSError, subprocess.TimeoutExpired):
        return None
    if walked.returncode != 0:
        return None
    bit = {commit: 1 << n for n, commit in enumerate(commits)}
    reaches: dict[str, int] = {}  # a commit -> the heads it is or descends from, as bits
    for line in walked.stdout.splitlines():  # parents come before their children
        commit, *parents = line.split()
        mask = bit.get(commit, 0)
        for parent in parents:
            mask |= reaches.get(parent, 0)
        reaches[commit] = mask
    if any(commit not in reaches for commit in commits):
        return None

    def is_ancestor(earlier: str, later: str) -> bool | None:
        if earlier == later:
            return True
        first, second = full.get(earlier), full.get(later)
        if first is None or second is None:
            return None
        return bool(reaches[second] & bit[first])

    return is_ancestor


def git_is_ancestor(root: Path, earlier: str, later: str) -> bool | None:
    """Whether `earlier` is an ancestor of `later` in `root`. None if either commit is missing."""
    if earlier == later:
        return True
    if not (git_has_object(root, earlier) and git_has_object(root, later)):
        return None
    try:
        with command("running git in", root, _GIT_TIMEOUT):
            done = subprocess.run(  # noqa: S603 - fixed git executable
                ["git", "merge-base", "--is-ancestor", earlier, later],
                cwd=root,
                env=_git_env(),
                capture_output=True,
                timeout=_GIT_TIMEOUT,
                check=False,
            )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if done.returncode == 0:
        return True
    if done.returncode == 1:
        return False
    return None


def _parse_name_status(text: str) -> list[tuple[str, str, str | None]]:
    """Parse `git diff --name-status` / `git diff-tree -r --name-status` output into
    `(status_letter, path, previous_path)` triples."""
    entries: list[tuple[str, str, str | None]] = []
    for raw in text.splitlines():
        if not raw.strip():
            continue
        parts = raw.split("\t")
        if len(parts) < 2:  # noqa: PLR2004
            continue
        code = parts[0][0].upper()
        if code in ("R", "C") and len(parts) >= 3:  # noqa: PLR2004
            prev = normalize_repo_path(_unquote_git_path(parts[1]))
            path = normalize_repo_path(_unquote_git_path(parts[2]))
            entries.append((code, path, prev))
        else:
            entries.append((code, normalize_repo_path(_unquote_git_path(parts[1])), None))
    return entries


def _safe_paths(paths: list[str]) -> list[str]:
    kept: list[str] = []
    seen: set[str] = set()
    for raw in paths:
        if not raw or len(raw) > 400 or path_problem(raw):  # noqa: PLR2004
            continue
        norm = normalize_repo_path(raw)
        if not norm or norm in seen or path_problem(norm):
            continue
        seen.add(norm)
        kept.append(norm)
        if len(kept) >= MAX_CHANGED_FILES:
            break
    return kept


def _summarize_entries(  # noqa: C901, PLR0912, PLR0913 - structured diff facts builder
    entries: list[tuple[str, str, str | None]],
    added_on_branch: set[str],
    patches_by_file: dict[str, str],
    rust_test_info: dict[str, tuple[bool, bool]],
    workflow_file: str,
    known: Known | None,
    tests_failed: list[str],
    cwd: str | None = None,
) -> DiffFacts:
    source_paths: list[str] = []
    existing_tests: list[str] = []
    new_tests: list[str] = []
    deleted_tests: list[str] = []
    touched_non_added: list[str] = []
    weakening_patches: list[str] = []
    deps = 0
    other = 0
    all_paths: list[str] = []

    for status, path, prev_path in entries:
        all_paths.append(path)
        if status != "A":
            touched_non_added.append(path)
            if prev_path:
                touched_non_added.append(prev_path)
        kind = classify_file(path)
        if kind == "source" and path.endswith(".rs"):
            touched_rs_tests, only_rs_tests = rust_test_info.get(path, (False, False))
            if touched_rs_tests and path in patches_by_file:
                weakening_patches.append(patches_by_file[path])
            if only_rs_tests:
                kind = "tests"
        if kind == "dependencies":
            deps += 1
        elif kind == "tests":
            if path in patches_by_file:
                weakening_patches.append(patches_by_file[path])
            if status == "D":
                existing_tests.append(path)
                deleted_tests.append(path)
            elif status == "A" or path in added_on_branch:
                new_tests.append(path)
            else:
                existing_tests.append(path)
        elif kind == "other":
            other += 1
        else:
            source_paths.append(path)

    # Local steps with an explicit `cwd` only cover files inside that folder (matching
    # `evidence_read.owns`). Workflow-level filters apply only when `cwd` is absent.
    covered: bool | None
    if not source_paths:
        covered = False
    elif cwd:
        prefix = normalize_repo_path(cwd).rstrip("/") + "/"
        covered = any(normalize_repo_path(p).startswith(prefix) for p in source_paths)
    elif known is not None and not known.error and workflow_file in known.files:
        covered = any(known.owns(workflow_file, p) for p in source_paths)
    else:
        covered = None

    touched_test_paths = [
        p
        for p in touched_non_added
        if classify_file(p) == "tests" or rust_test_info.get(p, (False, False))[0]
    ]
    return DiffFacts(
        source=len(source_paths),
        tests=len(existing_tests),
        new_tests=len(new_tests),
        dependencies=deps,
        other=other,
        covered_source_changed=covered,
        failed_tests_untouched=check_failed_tests_untouched(
            tests_failed, touched_non_added, touched_test_paths
        ),
        test_changes=detect_test_weakening(
            weakening_patches, removed_test_files=len(deleted_tests)
        ),
        changed_files=_safe_paths(all_paths),
        diff_status="read",
    )


def _git_added_paths(root: Path, base_ref: str | None, passed_ref: str) -> set[str]:
    if not base_ref or not git_has_object(root, base_ref):
        return set()
    out = _git_run(
        root, ["diff-tree", "-r", "--name-status", "--diff-filter=A", base_ref, passed_ref]
    )
    if out is None:
        return set()
    return {path for _code, path, _prev in _parse_name_status(out)}


def _git_show_blob(root: Path, ref: str, path: str) -> str | None:
    return _git_run(root, ["show", f"{ref}:{path}"])


def _compute_local_git_diff(  # noqa: PLR0913 - local git diff helper
    root: Path,
    failed_ref: str,
    passed_ref: str,
    base_ref: str | None,
    workflow_file: str,
    known: Known | None,
    tests_failed: list[str],
    cwd: str | None = None,
) -> DiffFacts | None:
    if not (git_has_object(root, failed_ref) and git_has_object(root, passed_ref)):
        return None
    ns = _git_run(root, ["diff-tree", "-r", "--name-status", "-M", failed_ref, passed_ref])
    if ns is None:
        return None
    entries = _parse_name_status(ns)
    added_on_branch = _git_added_paths(root, base_ref, passed_ref)
    inspect_paths: list[str] = []
    seen_inspect: set[str] = set()
    for _code, path, prev in entries:
        is_relevant = (
            classify_file(path) == "tests"
            or path.endswith(".rs")
            or (prev is not None and (classify_file(prev) == "tests" or prev.endswith(".rs")))
        )
        if not is_relevant:
            continue
        for candidate in (path, prev):
            if candidate is not None and candidate not in seen_inspect:
                seen_inspect.add(candidate)
                inspect_paths.append(candidate)
    patches_by_file: dict[str, str] = {}
    if inspect_paths:
        diff_text = _git_run(
            root, ["diff", "--unified=0", "-M", failed_ref, passed_ref, "--", *inspect_paths]
        )
        if diff_text is None:  # unreadable, e.g. blobs a partial clone lacks: not "no change"
            return None
        if diff_text:
            for fpath, fpatch in split_unified_diff_by_file(diff_text):
                patches_by_file[fpath] = fpatch
    rust_info: dict[str, tuple[bool, bool]] = {}
    for code, path, prev in entries:
        if not path.endswith(".rs") or path not in patches_by_file:
            continue
        old_text = _git_show_blob(root, failed_ref, prev or path) if code != "A" else None
        new_text = _git_show_blob(root, passed_ref, path) if code != "D" else None
        rust_info[path] = _rust_test_classification(patches_by_file[path], old_text, new_text)
    return _summarize_entries(
        entries,
        added_on_branch,
        patches_by_file,
        rust_info,
        workflow_file,
        known,
        tests_failed,
        cwd=cwd,
    )


def _github_compare(
    gh: GitHub,
    left: str,
    right: str,
    cache: dict[tuple[str, str], dict | None],
) -> dict | None:
    key = (left, right)
    if key not in cache:
        try:
            cache[key] = gh.get(f"compare/{left}...{right}")
        except (NotFound, SourceUnreadable):
            cache[key] = None
    return cache[key]


def _github_added_on_branch(
    root: Path | None,
    gh: GitHub,
    base_ref: str | None,
    failed_ref: str,
    passed_ref: str,
    cache: dict[tuple[str, str], dict | None],
) -> set[str]:
    if not base_ref or base_ref == failed_ref:
        return set()
    if root is not None and git_has_object(root, base_ref) and git_has_object(root, passed_ref):
        return _git_added_paths(root, base_ref, passed_ref)
    body = _github_compare(gh, base_ref, passed_ref, cache)
    if not isinstance(body, dict) or not isinstance(body.get("files"), list):
        return set()
    status = body.get("status")
    if status not in ("ahead", "identical"):
        return set()
    files = body["files"]
    if len(files) >= GITHUB_COMPARE_FILE_CAP:
        return set()
    return {
        normalize_repo_path(item["filename"])
        for item in files
        if isinstance(item, dict)
        and isinstance(item.get("filename"), str)
        and str(item.get("status", "")).lower() == "added"
    }


def compute_diff_facts(  # noqa: C901, PLR0912, PLR0913 - structured diff computation
    root: Path | None,
    gh: GitHub | None,
    failed_ref: str | None,
    passed_ref: str | None,
    base_ref: str | None,
    workflow_file: str,
    known: Known | None,
    tests_failed: list[str],
    *,
    compare_cache: dict[tuple[str, str], dict | None] | None = None,
    cwd: str | None = None,
) -> DiffFacts:
    """Compute diff facts between `failed_ref` and `passed_ref` without persisting file contents."""
    if failed_ref and passed_ref and failed_ref == passed_ref:
        return DiffFacts(
            source=0,
            tests=0,
            new_tests=0,
            dependencies=0,
            other=0,
            covered_source_changed=False,
            failed_tests_untouched=True if tests_failed else None,
            test_changes=[],
            changed_files=[],
            diff_status="same",
        )
    if not failed_ref or not passed_ref:
        return DiffFacts(diff_status="unavailable")
    if root is not None:
        local = _compute_local_git_diff(
            root, failed_ref, passed_ref, base_ref, workflow_file, known, tests_failed, cwd=cwd
        )
        if local is not None:
            return local
    if gh is None:
        return DiffFacts(diff_status="unavailable")
    cache = compare_cache if compare_cache is not None else {}
    body = _github_compare(gh, failed_ref, passed_ref, cache)
    if not isinstance(body, dict) or not isinstance(body.get("files"), list):
        return DiffFacts(diff_status="unavailable")
    cmp_status = body.get("status")
    if cmp_status == "identical":
        return DiffFacts(
            source=0,
            tests=0,
            new_tests=0,
            dependencies=0,
            other=0,
            covered_source_changed=False,
            failed_tests_untouched=True if tests_failed else None,
            test_changes=[],
            changed_files=[],
            diff_status="same",
        )
    if cmp_status != "ahead":
        return DiffFacts(diff_status="unavailable")
    merge_base = body.get("merge_base_commit")
    if isinstance(merge_base, dict) and isinstance(merge_base.get("sha"), str):
        if merge_base["sha"] != failed_ref:
            return DiffFacts(diff_status="unavailable")
    files = body["files"]
    if len(files) >= GITHUB_COMPARE_FILE_CAP:
        return DiffFacts(diff_status="unavailable")

    entries: list[tuple[str, str, str | None]] = []
    patches_by_file: dict[str, str] = {}
    rust_info: dict[str, tuple[bool, bool]] = {}
    status_map = {"added": "A", "removed": "D", "modified": "M", "renamed": "R", "copied": "C"}
    has_modified_test = False
    for item in files:
        if not isinstance(item, dict) or not isinstance(item.get("filename"), str):
            continue
        filename = normalize_repo_path(item["filename"])
        prev_raw = item.get("previous_filename")
        prev_name = normalize_repo_path(prev_raw) if isinstance(prev_raw, str) else None
        code = status_map.get(str(item.get("status", "modified")).lower(), "M")
        entries.append((code, filename, prev_name))
        if classify_file(filename) == "tests" and code == "M":
            has_modified_test = True
        if isinstance(item.get("patch"), str) and (
            classify_file(filename) == "tests" or filename.endswith(".rs")
        ):
            patches_by_file[filename] = item["patch"]
            if filename.endswith(".rs"):
                rust_info[filename] = _rust_test_classification(item["patch"], None, None)

    added_on_branch = (
        _github_added_on_branch(root, gh, base_ref, failed_ref, passed_ref, cache)
        if has_modified_test
        else set()
    )
    return _summarize_entries(
        entries,
        added_on_branch,
        patches_by_file,
        rust_info,
        workflow_file,
        known,
        tests_failed,
        cwd=cwd,
    )


def classify_pair(  # noqa: PLR0911, PLR0913 - explicit evidence rules, one return per label
    facts: dict[str, object],
    tests_failed: list[str],
    tests_passed_later: bool | None,
    test_changes: list[str],
    covered_source_changed: bool | None,
    failed_tests_untouched: bool | None,
    diff_status: str,
    *,
    later_skipped: bool = False,
) -> str:
    """Assign a failure-to-pass label strictly from recorded evidence.

    Never guesses a catch when facts are missing, contradictory, or weakened.
    """
    if later_skipped:
        return "skipped"
    if facts.get("base") == "moved":
        return "base-moved"
    if diff_status == "unavailable":
        return "mixed"
    source = facts.get("source")
    tests = facts.get("tests")
    new_tests = facts.get("new_tests")
    deps = facts.get("dependencies")
    other = facts.get("other")
    if not all(isinstance(v, int) for v in (source, tests, new_tests, deps, other)):
        return "mixed"
    assert isinstance(source, int) and isinstance(tests, int) and isinstance(new_tests, int)
    assert isinstance(deps, int) and isinstance(other, int)
    base_state = facts.get("base")
    ctx_state = facts.get("context")

    if (
        source == 0
        and tests == 0
        and new_tests == 0
        and deps == 0
        and other == 0
        and base_state == "same"
        and ctx_state == "same"
    ):
        return "repeat-passed"

    if source == 0 and (tests > 0 or new_tests > 0) and deps == 0:
        return "tests-weakened" if test_changes else "tests-changed"

    if (
        source > 0
        and not test_changes
        and deps == 0
        and ctx_state != "differs"
        and covered_source_changed is not False
    ):
        if (
            tests_failed
            and failed_tests_untouched is True
            and covered_source_changed is True
            and base_state == "same"
            and ctx_state == "same"
            and tests_passed_later is True
        ):
            return "confirmed-catch"
        if tests == 0 and failed_tests_untouched is not False:
            return "likely-catch"

    return "mixed"
