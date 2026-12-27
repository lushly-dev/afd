"""Log extraction, structured test-identity hygiene, and record schema validation/ranking for
`tests` and `pair` lines (Phase 3B, lushly-dev/afd#3488).
"""

from __future__ import annotations

import hashlib
import json
import re

from botcore.commands.gate_outcome.block import path_problem
from botcore.commands.gate_outcome.evidence import digest_text
from botcore.commands.gate_outcome.pairs_diff import (
    MAX_CHANGED_FILES,
    PAIR_LABELS,
    TEST_CHANGE_KINDS,
)
from botcore.commands.gate_outcome.record import parse_time, path_ok
from botcore.failures import failing_tests

# 2: a pull request run's base is the one it tested (#4470), so a pair by these rules outranks
# one an older collector wrote with the base branch's tip
PAIR_RULES = 2
TEST_LOG_STATUS = ("read", "none", "log-gone", "unreadable")
UNREADABLE_REASONS = ("log-gone", "unreadable")
DIFF_STATUS = ("same", "read", "unavailable", "none")
BASE_STATES = ("same", "moved", "unknown")
CONTEXT_STATES = ("same", "differs", "unknown")
MAX_FAILING_TESTS = 50
MAX_TEST_NAME = 300

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_STAMP = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?")
_PNPM = re.compile(r"^(\S*/\S*) [\w:.-]+: ")
_HEX16 = re.compile(r"[0-9a-f]{16}")
_HEX40 = re.compile(r"[0-9a-f]{40}")
_HEX40_64 = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_DIGEST24 = re.compile(r"[0-9a-f]{24}")
# What `actions/checkout` prints after checking out a pull request's merge commit
_CHECKED_OUT_MERGE = re.compile(
    r"HEAD is now at [0-9a-f]+ Merge ([0-9a-f]{40}) into ([0-9a-f]{40})"
)
_CHECK_MAX = 3 * 300 + 2 * 4000
_NAME_MAX = 300

# Structured test identity shapes kept verbatim; unverified free text is digested so raw prose or
# error diagnostics can never leak into a shared record.
_DIGEST_TOKEN = re.compile(r"digest:[0-9a-f]{16}")
_PYTEST_ID = re.compile(
    r"(?:[A-Za-z0-9_./@-]+/)?[A-Za-z0-9_.-]+\.py"
    r"(?:::(?:[^\s\[]|\[[^\]\x00-\x1f]{1,80}\])+)?"
)
_VITEST_ID = re.compile(
    r"(?:[A-Za-z0-9_./@-]+/)?[A-Za-z0-9_.-]+\.[cm]?[jt]sx?"
    r"(?:\s*>\s*[^\x00-\x1f]+|\s+\(the file failed to run\)(?:\s+\[[^\]\x00-\x1f]+\])?)?"
)
_NODE_LOC_ID = re.compile(
    r"(?:[A-Za-z0-9_./@-]+/)?[A-Za-z0-9_.-]+\.[cm]?[jt]sx?:\d+:\d+:\s+\S[^\x00-\x1f]*"
)
_PLAYWRIGHT_ID = re.compile(
    r"\[[A-Za-z0-9_.:-]+\]\s*›\s*[A-Za-z0-9_./@-]+\.[cm]?[jt]sx?(?::\d+:\d+)?\s*›\s*\S[^\x00-\x1f]*"
)
_CARGO_BIN_ID = re.compile(
    r"[A-Za-z0-9_.-]+\s+(?:[A-Za-z0-9_./@-]+/)?[A-Za-z0-9_.-]+\.rs:\s+[A-Za-z0-9_:<>-]+"
)
_CARGO_DOC_ID = re.compile(r"[A-Za-z0-9_.-]+\s+doc-tests:\s+[A-Za-z0-9_.:/\[\]() -]+")
_CARGO_BARE_ID = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+")
_CTEST_ID = re.compile(r"ctest:\s+[A-Za-z0-9_.:/-]+")
_STRUCTURED_TEST_PATTERNS = (
    _DIGEST_TOKEN,
    _PYTEST_ID,
    _NODE_LOC_ID,
    _VITEST_ID,
    _PLAYWRIGHT_ID,
    _CARGO_BIN_ID,
    _CARGO_DOC_ID,
    _CARGO_BARE_ID,
    _CTEST_ID,
)

# Passing/skipping log patterns used to positively confirm named failing tests in CI passing logs.
_CARGO_RUNNING = re.compile(
    r"^\s*Running (?:unittests )?(\S+) \((?:.*[/\\])?([^/\\()]+?)(?:-[0-9a-f]{6,})?(?:\.exe)?\)"
)
_CARGO_DOCTESTS = re.compile(r"^\s*Doc-tests (\S+)")
_CARGO_OK = re.compile(r"^test (.+?) \.\.\. ok$")
_CARGO_IGNORED = re.compile(r"^test (.+?) \.\.\. ignored$")
_PYTEST_NODE = r"\S+?\.py::(?:[^\s\[]|\[[^\]\x00-\x1f]*\])+"
_PYTEST_PASS_POST = re.compile(rf"^({_PYTEST_NODE})\s+PASSED\b")
_PYTEST_PASS_PRE = re.compile(rf"^PASSED\s+({_PYTEST_NODE})(?:\s|$)")
_PYTEST_SKIP_POST = re.compile(rf"^({_PYTEST_NODE})\s+(?:SKIPPED|XFAIL)\b")
_PYTEST_SKIP_PRE = re.compile(rf"^(?:SKIPPED|XFAIL)\s+(?:\[\d+\]\s+)?({_PYTEST_NODE})(?:\s|$)")
_VITEST_PASS = re.compile(
    r"^\s*[✓✔√]\s+(?:\|([^|]+)\|\s+)?(\S+\.[cm]?[jt]sx?)\s*(>\s*.+?)(?:\s+\d+\s*m?s)?\s*$"
)
_VITEST_SKIP = re.compile(
    r"^\s*[↓↷⊘-]\s+(?:\|([^|]+)\|\s+)?(\S+\.[cm]?[jt]sx?)\s*(>\s*.+?)(?:\s+\(skipped\))?\s*$",
    re.I,
)
_TAP_OK = re.compile(r"^\s*ok \d+ - (.+?)$")
_TAP_DIRECTIVE = re.compile(r"\s#\s*(?:TODO|SKIP)\b", re.I)
_NODE_PASS = re.compile(r"^\s*[✔✓]\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$")
_CTEST_PASS = re.compile(r"^\s*\d+/\d+\s+Test\s+#\d+:\s+(.+?)\s+\.+\s+Passed\b")
_CTEST_SKIP = re.compile(r"^\s*\d+/\d+\s+Test\s+#\d+:\s+(.+?)\s+\.+\s+(?:Skipped|Not Run)\b")
_PLAYWRIGHT_PASS = re.compile(
    r"^\s*[✓✔]\s+(?:\d+\s+)?(\[[^\]]+\]\s*›\s*.+?)(?:\s+\([\d.]+m?s\))?\s*$"
)
_PLAYWRIGHT_SKIP = re.compile(r"^\s*[-⊘]\s+(?:\d+\s+)?(\[[^\]]+\]\s*›\s*.+?)\s*$")


def strip_actions_timestamps(log_text: str) -> str:
    """Remove GitHub Actions' per-line UTC timestamp prefix (and optional UTF-8 BOM)."""
    return "\n".join(_STAMP.sub("", line) for line in log_text.splitlines())


def is_kept_test_name(value: object) -> bool:
    """Whether `value` is a validated structured test identity or an opaque `digest:<16hex>`."""
    if not isinstance(value, str) or not (0 < len(value) <= MAX_TEST_NAME):
        return False
    if _CONTROL.search(value) is not None:
        return False
    if ".." in value.split("/") or "://" in value:
        return False
    return any(pattern.fullmatch(value) is not None for pattern in _STRUCTURED_TEST_PATTERNS)


def sanitize_test_name(value: object) -> str | None:
    """One sanitized failing-test identity: structured runner ID kept, free text digested."""
    if not isinstance(value, str):
        return None
    cleaned = _CONTROL.sub(" ", value).strip()
    if not cleaned:
        return None
    cleaned = cleaned[:MAX_TEST_NAME]
    if is_kept_test_name(cleaned):
        return cleaned
    return digest_text(cleaned)


def sanitize_test_names(values: object, limit: int = MAX_FAILING_TESTS) -> tuple[list[str], int]:
    """Deduplicated bounded failing test identities and total unique count before capping."""
    if not isinstance(values, list):
        return [], 0
    seen: set[str] = set()
    kept: list[str] = []
    for item in values:
        name = sanitize_test_name(item)
        if name is None or name in seen:
            continue
        seen.add(name)
        if len(kept) < limit:
            kept.append(name)
    return kept, len(seen)


def extract_ci_failing_tests(log_text: str) -> tuple[str, int, list[str]]:
    """Extract failing test names from a CI job log using `botcore.failures.failing_tests`.

    Strips GitHub Actions per-line timestamps first so anchored runner regexes match real logs.
    Returns `(status, total, bounded_names)`. Never returns raw log lines.
    """
    cleaned_log = strip_actions_timestamps(log_text)
    names, total = sanitize_test_names(failing_tests(cleaned_log))
    return ("read" if names else "none"), total, names


def extract_runner_image_digest(log_text: str) -> str | None:
    """Extract a 16-hex digest of the observed GitHub Actions runner OS and image version from the
    `Set up job` header (`Operating System` and `Runner Image` groups), or None when absent."""
    os_lines: list[str] = []
    image: str | None = None
    version: str | None = None
    section: str | None = None
    for raw in log_text.splitlines()[:300]:
        line = _ANSI.sub("", _STAMP.sub("", raw)).strip()
        if line == "##[group]Operating System":
            section = "os"
            continue
        if line == "##[group]Runner Image":
            section = "image"
            continue
        if line == "##[endgroup]":
            section = None
            continue
        if section == "os" and line and len(os_lines) < 5:  # noqa: PLR2004
            os_lines.append(line)
        elif section == "image":
            if line.startswith("Image:"):
                image = line.partition(":")[2].strip()
            elif line.startswith("Version:"):
                version = line.partition(":")[2].strip()
    if image and (version or os_lines):
        payload = json.dumps(
            {"os": os_lines, "image": image, "version": version or ""},
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    return None


def extract_tested_base(log_text: str, head: str | None) -> str | None:
    """The base a pull request run tested: the first parent of the merge commit its checkout
    printed (`HEAD is now at <merge> Merge <head> into <base>`), for the run's own head only.
    None when no checkout of that head is in the log, or two of it name different bases
    (lushly-dev/afd#4470)."""
    if not head:
        return None
    found: set[str] = set()
    for raw in log_text.splitlines():
        if "HEAD is now at" not in raw:
            continue
        match = _CHECKED_OUT_MERGE.search(_ANSI.sub("", raw))
        if match is not None and match.group(1) == head:
            found.add(match.group(2))
    return found.pop() if len(found) == 1 else None


def check_tests_in_passing_log(log_text: str, tests_failed: list[str]) -> str:  # noqa: C901, PLR0912
    """Check whether every named failing test positively passed or was explicitly skipped in a CI
    passing job log. Returns `'passed'`, `'skipped'`, or `'unknown'`."""
    if not tests_failed or not log_text:
        return "unknown"
    passed_exact: set[str] = set()
    skipped_exact: set[str] = set()
    cargo_binary: str | None = None

    for raw in log_text.splitlines():
        line = _ANSI.sub("", _STAMP.sub("", raw)).rstrip()
        package = None
        if prefix := _PNPM.match(line):
            package, line = prefix[1], line[prefix.end() :]
        within = f"{package}/" if package else ""

        if running := _CARGO_RUNNING.match(line):
            cargo_binary = f"{running[2]} {running[1]}"
            continue
        if doctests := _CARGO_DOCTESTS.match(line):
            cargo_binary = f"{doctests[1]} doc-tests"
            continue
        if m := _CARGO_OK.match(line):
            passed_exact.add(f"{cargo_binary}: {m[1]}" if cargo_binary else m[1])
            passed_exact.add(m[1])
            continue
        if m := _CARGO_IGNORED.match(line):
            skipped_exact.add(f"{cargo_binary}: {m[1]}" if cargo_binary else m[1])
            skipped_exact.add(m[1])
            continue
        if m := (_PYTEST_SKIP_POST.match(line) or _PYTEST_SKIP_PRE.match(line)):
            skipped_exact.add(f"{within}{m[1]}")
            skipped_exact.add(m[1])
            continue
        if m := (_PYTEST_PASS_POST.match(line) or _PYTEST_PASS_PRE.match(line)):
            passed_exact.add(f"{within}{m[1]}")
            passed_exact.add(m[1])
            continue
        if m := _VITEST_SKIP.match(line):
            proj, fpath, rest = m[1], m[2], m[3].strip()
            base_name = f"{within}{fpath} {rest}"
            skipped_exact.add(f"{base_name} [{proj.strip()}]" if proj else base_name)
            skipped_exact.add(base_name)
            continue
        if m := _VITEST_PASS.match(line):
            proj, fpath, rest = m[1], m[2], m[3].strip()
            base_name = f"{within}{fpath} {rest}"
            passed_exact.add(f"{base_name} [{proj.strip()}]" if proj else base_name)
            passed_exact.add(base_name)
            continue
        if m := _PLAYWRIGHT_SKIP.match(line):
            skipped_exact.add(m[1].strip())
            continue
        if m := _PLAYWRIGHT_PASS.match(line):
            passed_exact.add(m[1].strip())
            continue
        if m := _CTEST_SKIP.match(line):
            skipped_exact.add(f"ctest: {m[1].strip()}")
            continue
        if m := _CTEST_PASS.match(line):
            passed_exact.add(f"ctest: {m[1].strip()}")
            continue
        if m := _TAP_OK.match(line):
            if _TAP_DIRECTIVE.search(m[1]):
                leaf = _TAP_DIRECTIVE.sub("", m[1]).strip()
                skipped_exact.add(leaf)
                skipped_exact.add(digest_text(leaf))
            else:
                leaf = m[1].strip()
                passed_exact.add(leaf)
                passed_exact.add(digest_text(leaf))
            continue
        if m := _NODE_PASS.match(line):
            leaf = m[1].strip()
            passed_exact.add(leaf)
            passed_exact.add(digest_text(leaf))

    def _matches_set(test_name: str, pool: set[str]) -> bool:
        if test_name in pool:
            return True
        # node:test leaves include `<file>:<line>:<col>: <leaf>` in failures vs `<leaf>` in pass
        if ": " in test_name and _NODE_LOC_ID.fullmatch(test_name):
            leaf = test_name.split(": ", 1)[1]
            if leaf in pool:
                return True
        return False

    for name in tests_failed:
        if _matches_set(name, skipped_exact):
            return "skipped"

    if all(_matches_set(name, passed_exact) for name in tests_failed):
        return "passed"
    return "unknown"


def runner_digest(labels: object) -> str | None:
    """A 16-hex digest of a CI job's requested runner labels so runner class differences are
    preserved without ever writing raw runner labels or hostnames into the record."""
    if not isinstance(labels, list):
        return None
    cleaned = sorted(
        {str(item).strip().lower() for item in labels if isinstance(item, str) and item.strip()}
    )
    if not cleaned:
        return None
    raw = json.dumps(cleaned, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def pair_id(source: str, check: str, where: str, first_failed_key: str) -> str:
    raw = json.dumps(
        [source, check, where, first_failed_key], separators=(",", ":"), ensure_ascii=False
    )
    return f"pair:{source}:{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]}"


# ── Record schema validation & ranking ──────────────────────────────────────


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def _test_name_ok(value: object) -> bool:
    return is_kept_test_name(value)


def _repo_path_ok(value: object) -> bool:
    return path_ok(value) and len(value) <= 400 and not path_problem(value)  # type: ignore[arg-type]  # noqa: PLR2004


def _run_ref_ok(value: object, source: str) -> bool:
    if source == "ci":
        return type(value) is int and value >= 1
    return isinstance(value, str) and _UUID.fullmatch(value) is not None


def checked_tests(line: dict, base: dict) -> dict | None:  # noqa: PLR0911
    """Validate a `tests` line (`tests:<run>:<attempt>`), dropping unknown fields."""
    run, attempt = line.get("run"), line.get("attempt")
    if not _count(run) or not _count(attempt) or base["id"] != f"tests:{run}:{attempt}":
        return None
    jobs = line.get("jobs")
    if not isinstance(jobs, list) or len(jobs) > 500:  # noqa: PLR2004
        return None
    kept_jobs = []
    job_names: set[str] = set()
    for entry in jobs:
        if not (isinstance(entry, list) and len(entry) == 4):  # noqa: PLR2004
            return None
        job_name, status, total, tests = entry
        if not (
            isinstance(job_name, str)
            and 0 < len(job_name) <= _NAME_MAX
            and _CONTROL.search(job_name) is None
            and status in TEST_LOG_STATUS
            and _count(total)
            and isinstance(tests, list)
            and len(tests) <= MAX_FAILING_TESTS
            and all(_test_name_ok(t) for t in tests)
        ):
            return None
        kept_jobs.append([job_name, status, total, tests])
        job_names.add(job_name)

    images = line.get("images")
    if images is not None and not (
        isinstance(images, list)
        and len(images) == len(kept_jobs)
        and all(
            v is None or (isinstance(v, str) and _HEX16.fullmatch(v) is not None) for v in images
        )
    ):
        return None

    unreadable_jobs = line.get("unreadable_jobs")
    kept_unreadable: list[list[str]] | None = None
    if unreadable_jobs is not None:
        if not isinstance(unreadable_jobs, list) or len(unreadable_jobs) > len(kept_jobs):
            return None
        kept_unreadable = []
        for item in unreadable_jobs:
            if not (
                isinstance(item, list)
                and len(item) == 2  # noqa: PLR2004
                and isinstance(item[0], str)
                and item[0] in job_names
                and item[1] in UNREADABLE_REASONS
            ):
                return None
            kept_unreadable.append([item[0], item[1]])

    out: dict = {**base, "run": run, "attempt": attempt, "jobs": kept_jobs}
    if images is not None and any(v is not None for v in images):
        out["images"] = images
    if kept_unreadable:
        out["unreadable_jobs"] = kept_unreadable
    return out


def tests_rank(line: dict) -> tuple[int, int]:
    """More successfully read jobs outranks fewer; ties break on total recorded jobs so two
    concurrent `log-gone` writes in the same millisecond never drop the second job."""
    return (sum(entry[1] in ("read", "none") for entry in line["jobs"]), len(line["jobs"]))


def _facts_ok(value: object) -> bool:
    if value is None:
        return True
    if not isinstance(value, dict):
        return False
    expected = {"source", "tests", "new_tests", "dependencies", "other", "base", "context"}
    if set(value) != expected:
        return False
    for key in ("source", "tests", "new_tests", "dependencies", "other"):
        if value[key] is not None and not _count(value[key]):
            return False
    return value["base"] in BASE_STATES and value["context"] in CONTEXT_STATES


def _pair_invariants_ok(  # noqa: PLR0911, PLR0913 - cross-field & label invariants
    source: str,
    where: str,
    pr: int | None,
    passed_run: object,
    passed_attempt: object,
    passed_at: object,
    passed_head: object,
    passed_tree: object,
    label: str,
    facts: dict | None,
    tests_failed: list[str],
    tests_passed_later: bool | None,
    test_changes: list[str],
    changed_files: list[str],
    diff_status: str,
) -> bool:
    if source == "local":
        if where != "local" or pr is not None or passed_attempt is not None:
            return False
    else:
        if where == "local":
            return False
        if passed_run is not None and not (type(passed_attempt) is int and passed_attempt >= 1):
            return False

    unpaired = label in ("unresolved", "superseded")
    if unpaired:
        return (
            passed_run is None
            and passed_attempt is None
            and passed_at is None
            and passed_head is None
            and passed_tree is None
            and facts is None
            and tests_passed_later is None
            and not test_changes
            and not changed_files
            and diff_status == "none"
        )
    if passed_run is None or passed_at is None or facts is None or diff_status == "none":
        return False
    if label == "skipped":
        return tests_passed_later is not True
    if label == "base-moved":
        return facts["base"] == "moved"
    if label == "repeat-passed":
        return (
            diff_status in ("same", "read")
            and facts["base"] == "same"
            and facts["context"] == "same"
            and all(
                facts[k] == 0 for k in ("source", "tests", "new_tests", "dependencies", "other")
            )
        )
    if label == "confirmed-catch":
        return (
            bool(tests_failed)
            and tests_passed_later is True
            and not test_changes
            and diff_status == "read"
            and facts["base"] == "same"
            and facts["context"] == "same"
            and isinstance(facts["source"], int)
            and facts["source"] > 0
            and facts["dependencies"] == 0
        )
    if label == "likely-catch":
        return (
            not test_changes
            and diff_status == "read"
            and facts["base"] != "moved"
            and facts["context"] != "differs"
            and isinstance(facts["source"], int)
            and facts["source"] > 0
            and facts["tests"] == 0
            and facts["dependencies"] == 0
        )
    if label == "tests-weakened":
        return (
            bool(test_changes)
            and facts["source"] == 0
            and facts["dependencies"] == 0
            and isinstance(facts["tests"], int)
            and isinstance(facts["new_tests"], int)
            and (facts["tests"] + facts["new_tests"]) > 0
        )
    if label == "tests-changed":
        return (
            not test_changes
            and facts["source"] == 0
            and facts["dependencies"] == 0
            and isinstance(facts["tests"], int)
            and isinstance(facts["new_tests"], int)
            and (facts["tests"] + facts["new_tests"]) > 0
        )
    return label == "mixed"


def checked_pair(line: dict, base: dict) -> dict | None:  # noqa: C901, PLR0911, PLR0912
    """Validate a `pair` evidence line, dropping unknown fields so no prose or output leaks."""
    source = line.get("source")
    if source not in ("ci", "local"):
        return None
    prefix = f"pair:{source}:"
    ident = base["id"]
    if not ident.startswith(prefix) or not _DIGEST24.fullmatch(ident.removeprefix(prefix)):
        return None
    check, workflow, where = line.get("check"), line.get("workflow"), line.get("where")
    if not (
        isinstance(check, str)
        and 0 < len(check) <= _CHECK_MAX
        and _CONTROL.search(check) is None
        and isinstance(workflow, str)
        and 0 < len(workflow) <= _NAME_MAX
        and _CONTROL.search(workflow) is None
        and isinstance(where, str)
        and 0 < len(where) <= 60  # noqa: PLR2004
        and _CONTROL.search(where) is None
    ):
        return None
    pr = line.get("pr")
    if pr is not None and not (type(pr) is int and pr >= 1):
        return None
    failed_run = line.get("failed_run")
    if not _run_ref_ok(failed_run, source):
        return None
    failed_attempt = line.get("failed_attempt")
    if source == "ci":
        if not (type(failed_attempt) is int and failed_attempt >= 1):
            return None
        first_key = f"{failed_run}:{failed_attempt}"
    else:
        if failed_attempt is not None:
            return None
        first_key = str(failed_run)
    if ident != pair_id(source, check, where, first_key):
        return None
    if parse_time(line.get("failed_at")) is None:
        return None
    attempts = line.get("attempts")
    if not (type(attempts) is int and attempts >= 1):
        return None
    passed_run = line.get("passed_run")
    if passed_run is not None and not _run_ref_ok(passed_run, source):
        return None
    passed_attempt = line.get("passed_attempt")
    if passed_attempt is not None and not (type(passed_attempt) is int and passed_attempt >= 1):
        return None
    passed_at = line.get("passed_at")
    if passed_at is not None and parse_time(passed_at) is None:
        return None
    for sha_key in ("failed_head", "passed_head"):
        val = line.get(sha_key)
        if val is not None and not (isinstance(val, str) and _HEX40.fullmatch(val)):
            return None
    for tree_key in ("failed_tree", "passed_tree"):
        val = line.get(tree_key)
        if val is not None and not (isinstance(val, str) and _HEX40_64.fullmatch(val)):
            return None
    label = line.get("label")
    if label not in PAIR_LABELS:
        return None
    facts = line.get("facts")
    if not _facts_ok(facts):
        return None
    tests_failed = line.get("tests_failed")
    if not (
        isinstance(tests_failed, list)
        and len(tests_failed) <= MAX_FAILING_TESTS
        and all(_test_name_ok(t) for t in tests_failed)
    ):
        return None
    passed_later = line.get("tests_passed_later")
    if passed_later is not None and type(passed_later) is not bool:
        return None
    test_changes = line.get("test_changes")
    if not (
        isinstance(test_changes, list)
        and len(test_changes) <= len(TEST_CHANGE_KINDS)
        and all(item in TEST_CHANGE_KINDS for item in test_changes)
        and len(set(test_changes)) == len(test_changes)
    ):
        return None
    changed_files = line.get("changed_files")
    if not (
        isinstance(changed_files, list)
        and len(changed_files) <= MAX_CHANGED_FILES
        and all(_repo_path_ok(p) for p in changed_files)
    ):
        return None
    diff_status = line.get("diff_status")
    if diff_status not in DIFF_STATUS:
        return None
    if not _pair_invariants_ok(
        source,
        where,
        pr,
        passed_run,
        passed_attempt,
        passed_at,
        line.get("passed_head"),
        line.get("passed_tree"),
        label,
        facts,
        tests_failed,
        passed_later,
        test_changes,
        changed_files,
        diff_status,
    ):
        return None
    return {
        **base,
        "source": source,
        "check": check,
        "workflow": workflow,
        "where": where,
        "pr": pr,
        "failed_run": failed_run,
        "failed_attempt": failed_attempt,
        "failed_at": line["failed_at"],
        "attempts": attempts,
        "failed_head": line.get("failed_head"),
        "failed_tree": line.get("failed_tree"),
        "passed_run": passed_run,
        "passed_attempt": passed_attempt,
        "passed_at": passed_at,
        "passed_head": line.get("passed_head"),
        "passed_tree": line.get("passed_tree"),
        "label": label,
        "facts": facts,
        "tests_failed": tests_failed,
        "tests_passed_later": passed_later,
        "test_changes": test_changes,
        "changed_files": changed_files,
        "diff_status": diff_status,
    }


def pair_rank(line: dict) -> tuple[int, int, int, int]:
    """Ranking for `pair` lines sharing one id: resolved pass/skip > superseded > unresolved,
    then readable diff > unavailable, then more named failing tests, then more attempts."""
    label = line["label"]
    if label not in ("unresolved", "superseded"):
        status_rank = 3
    elif label == "superseded":
        status_rank = 1
    else:
        status_rank = 0
    diff_status = line["diff_status"]
    diff_rank = 2 if diff_status in ("same", "read") else (1 if diff_status == "unavailable" else 0)
    return (status_rank, diff_rank, len(line["tests_failed"]), line["attempts"])


def dedupe_pairs(pairs: dict[str, dict]) -> dict[str, dict]:
    """Reconcile overlapping streak IDs that resolve to the same passing run (e.g. when widening a
    collection window or merging shared records prepends an earlier failure onto a previously
    recorded streak). Keeps the widest streak per `(source, check, where, passed_run,
    passed_attempt)` and leaves unpaired records untouched."""
    kept: dict[str, dict] = {}
    by_pass: dict[tuple, dict] = {}
    for ident, line in pairs.items():
        if line["passed_run"] is None:
            kept[ident] = line
            continue
        key = (
            line["source"],
            line["check"],
            line["where"],
            line["passed_run"],
            line["passed_attempt"],
        )
        prev = by_pass.get(key)
        if prev is None:
            by_pass[key] = line
            continue
        prev_time = parse_time(prev["failed_at"])
        curr_time = parse_time(line["failed_at"])
        prev_key = (
            prev["attempts"],
            -(prev_time.timestamp() if prev_time else 0.0),
            pair_rank(prev),
            prev["id"],
        )
        curr_key = (
            line["attempts"],
            -(curr_time.timestamp() if curr_time else 0.0),
            pair_rank(line),
            line["id"],
        )
        if curr_key > prev_key:
            by_pass[key] = line
    for line in by_pass.values():
        kept[line["id"]] = line
    return kept


def step_conclusion(steps: dict, place: int, index: int) -> str | None:
    ends = steps.get("conclusions")
    if ends is None:
        return "success" if steps.get("v", 1) >= 2 else None  # noqa: PLR2004
    try:
        return ends[place][1][index]
    except IndexError:
        return None


def job_id_for_place(steps: dict, place: int) -> int | None:
    job_ids = steps.get("job_ids")
    if isinstance(job_ids, list) and place < len(job_ids) and type(job_ids[place]) is int:
        return job_ids[place]
    for field_name in ("failed_jobs", "groups"):
        entries = steps.get(field_name)
        if isinstance(entries, list):
            for p, jid in entries:
                if p == place and type(jid) is int:
                    return jid
    return None


def ci_step_outcome(step_end: str | None, run_conclusion: str | None) -> str | None:
    if step_end in ("failure", "timed_out"):
        return "failed"
    if step_end == "success":
        return "passed"
    if step_end == "skipped" and run_conclusion == "success":
        return "skipped"
    return None


def ci_group_cmd_outcome(
    step_end: str | None, group_entry: list | None, cmd: str, run_conclusion: str | None
) -> str | None:
    if step_end == "skipped" and run_conclusion == "success":
        return "skipped"
    if step_end not in ("success", "failure", "timed_out"):
        return None
    if group_entry is not None and group_entry[2] == "read":
        for name, end, _secs in group_entry[4]:
            if name == cmd:
                if end == "passed":
                    return "passed"
                if end == "failed":
                    return "failed"
                return None
        return "skipped" if run_conclusion == "success" else None
    return "passed" if step_end == "success" else None


def base_state(first_base: str | None, later_base: str | None) -> str:
    if first_base is None or later_base is None:
        return "unknown"
    return "same" if first_base == later_base else "moved"


def local_context_state(first_ctx: str | None, later_ctx: str | None) -> str:
    if first_ctx is None or later_ctx is None:
        return "unknown"
    return "same" if first_ctx == later_ctx else "differs"


def ci_context_state(
    first_labels: str | None,
    first_image: str | None,
    later_labels: str | None,
    later_image: str | None,
) -> str:
    """Compare CI runner context strictly from observed OS/image digests; fall back to requested
    labels only to detect definite differences (`differs`), never to claim `same`."""
    if first_image is not None and later_image is not None:
        if first_image != later_image:
            return "differs"
        if first_labels is not None and later_labels is not None and first_labels != later_labels:
            return "differs"
        return "same"
    if first_labels is not None and later_labels is not None and first_labels != later_labels:
        return "differs"
    return "unknown"


def same_pair(new: dict, held: dict | None) -> bool:
    if held is None:
        return False
    return {k: v for k, v in new.items() if k != "at"} == {
        k: v for k, v in held.items() if k != "at"
    }


def verify_tests_by_check(
    line: dict, known: object, seen: dict[str, set[str]], outcomes: dict
) -> dict[str, list[str]]:
    """Map `verify["failures"]` onto failed check IDs for a local verify run."""
    failures = line.get("failures")
    if not isinstance(failures, dict):
        return {}
    all_tests: list[str] = list(failures.get("tests") or [])
    step_to_tests = {
        item[0]: list(item[1])
        for item in (failures.get("by_step") or [])
        if isinstance(item, list) and len(item) == 2 and isinstance(item[0], int)  # noqa: PLR2004
    }

    from botcore.commands.gate_outcome.checks import Known, check_id, local_id
    from botcore.commands.gate_outcome.evidence import resolve_verify_step_name
    from botcore.commands.gate_outcome.report_checks import leg_of

    k_known = known if isinstance(known, Known) else None
    by_check: dict[str, list[str]] = {}
    for index, entry in enumerate(line["steps"]):
        if index not in step_to_tests:
            continue
        workflow, job, leg, step, name, _result, _cwd, commands = entry
        tests = step_to_tests[index]
        if job is None:
            ident = local_id(resolve_verify_step_name(workflow, None, name, k_known))
            by_check.setdefault(ident, []).extend(tests)
        else:
            leg_name = leg_of(k_known, workflow, job, leg, line.get("node"), seen)
            base = check_id(workflow, leg_name, step)
            if commands:
                failed_cmds = [cmd for cmd, end in commands if end == "failed"]
                if len(failed_cmds) == 1:
                    by_check.setdefault(check_id(base, failed_cmds[0]), []).extend(tests)
            else:
                by_check.setdefault(base, []).extend(tests)

    failed_checks = [ident for ident, data in outcomes.items() if data[0] == "failed"]
    if not by_check and all_tests and len(failed_checks) == 1:
        by_check[failed_checks[0]] = all_tests
    return {k: sanitize_test_names(v)[0] for k, v in by_check.items()}


def verify_cwds_by_check(
    line: dict, known: object, seen: dict[str, set[str]]
) -> dict[str, str | None]:
    from botcore.commands.gate_outcome.checks import Known, check_id, local_id
    from botcore.commands.gate_outcome.evidence import resolve_verify_step_name
    from botcore.commands.gate_outcome.report_checks import leg_of

    k_known = known if isinstance(known, Known) else None
    cwds: dict[str, str | None] = {}
    for entry in line["steps"]:
        workflow, job, leg, step, name, _result, cwd, commands = entry
        if job is None:
            cwds[local_id(resolve_verify_step_name(workflow, None, name, k_known))] = cwd
        else:
            leg_name = leg_of(k_known, workflow, job, leg, line.get("node"), seen)
            base = check_id(workflow, leg_name, step)
            if commands:
                for cmd, _end in commands:
                    cwds[check_id(base, cmd)] = cwd
            else:
                cwds[base] = cwd
    return cwds
