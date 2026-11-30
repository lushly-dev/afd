"""Every test a run's runners reported failed, read from its whole log.

One reader for every caller: botcore-factory's lane names each failing test in an ejection
(lushly-dev/afd#1607), ``failing_tests_read`` serves it on the command line and to the proof a
finding's check needs (lushly-dev/afd#3182), and the gate-outcome commands can read CI logs
with it. Core cannot import a plugin, so it lives here. The lane's validation runs every suite to
the end (AFD's is ``pnpm verify --keep-going``, with ``cargo test --no-fail-fast``), and the
reader reads the runners' own marks:

- cargo: ``test <name> ... FAILED``, named with the binary from the ``Running`` line before it
  (its crate and source, so two crates' ``src/lib.rs`` stay apart) or ``Doc-tests <crate>``.
- vitest: ``FAIL [|project|] <file> > <name>``; a file that failed to run is named as such.
- pytest: the ``FAILED`` and ``ERROR`` rows of its short summary, with the full node id.
- node:test: the leaves its spec reporter lists under ``✖ failing tests:``, with their location;
  without that list, ``✖`` lines that are not suites, and TAP's ``not ok`` without a directive.
- CTest: the rows under ``The following tests FAILED:``.
- Playwright: the numbered rows of its list reporter's summary (``1) [chromium] › ...``).

``pnpm -r``'s package prefix is kept in a vitest or pytest name, so one file name in two packages
stays two failures. A suite that failed without naming a test (a lint, a build) is not among the
tests: ``other_failures`` names it from ``pnpm verify``'s summary, with a full disk and a run
that failed and named nothing.
"""

from __future__ import annotations

import re

_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
#: ``pnpm -r``'s prefix on a package's output: its directory, then the script.
_PNPM = re.compile(r"^(\S*/\S*) [\w:.-]+: ")
_CARGO_RUNNING = re.compile(
    r"^\s*Running (?:unittests )?(\S+) \((?:.*[/\\])?([^/\\()]+?)(?:-[0-9a-f]{6,})?(?:\.exe)?\)"
)
_CARGO_DOCTESTS = re.compile(r"^\s*Doc-tests (\S+)")
_CARGO_FAILED = re.compile(r"^test (.+?) \.\.\. FAILED$")
#: ``pnpm verify``'s summary row (``  FAIL  612s  name``), which names a suite, not a test.
_SUMMARY_FAIL = re.compile(r"^\s*FAIL\s+\d+s\s+\S")
_VITEST_FAILED = re.compile(r"^\s*FAIL\s+(?:\|([^|]+)\|\s+)?(\S+\.[cm]?[jt]sx?)\b\s*(.*)$")
_PYTEST_FAILED = re.compile(r"^(?:FAILED|ERROR) (\S+?\.py(?:::.+?)?)(?: - .*)?$")
_PLAYWRIGHT_FAILED = re.compile(r"^\s*\d+\) (\[[^\]]+\] › .+?)\s*─*$")
_CTEST_HEADER = re.compile(r"^The following tests FAILED:")
_CTEST_ROW = re.compile(r"^\s*\d+ - (.+?) \([^)]*\)\s*$")
_NODE_SUMMARY = re.compile(r"^✖ failing tests:$")
_NODE_LOCATION = re.compile(r"^test at (\S+)$")
_NODE_SUITE = re.compile(r"^\s*▶ (.+?)$")
_NODE_FAILED = re.compile(r"^\s*✖ (.+?)(?: \([\d.]+m?s\))?$")
_TAP_FAILED = re.compile(r"^\s*not ok \d+ - (.+?)$")
_TAP_DIRECTIVE = re.compile(r"\s#\s*(?:TODO|SKIP)\b", re.I)
#: A linter's tally that also starts with ``✖`` (``✖ 3 problems (3 errors, 0 warnings)``).
_NOT_A_TEST = re.compile(r"^\d+ problems?\b")


#: A job that ran out of disk: the host's trouble, never the branch's (lushly-dev/afd#1641).
_DISK_FULL = re.compile(
    r"\bENOSPC\b|No space left on device|not enough space on the disk|disk quota exceeded", re.I
)
#: A runner's row for one test, passed or failed, or pytest's header for one: a test may be
#: named for the case (``handles ENOSPC``), which says nothing about this host's disk.
_TEST_ROW = re.compile(
    r"^\s*(?:[✓✔√✗✖×]|FAIL\b|PASS\b|not ok\b|ok \d|test .+ \.\.\. |_{3,}|\d+\) \[)"
    r"|::\S|\b(?:PASSED|FAILED|XFAIL|XPASS)\b"
)


def disk_full(text: str) -> str | None:
    """The first line of a job's whole log that says the disk is full, or None. A runner's row
    for a test, or a test's name, is never read as one."""
    for raw in text.splitlines():
        line = _ANSI.sub("", raw).strip()
        if prefix := _PNPM.match(line):
            line = line[prefix.end() :].strip()
        if _DISK_FULL.search(line) and not _TEST_ROW.search(line):
            return line
    return None


def failing_tests(text: str) -> list[str]:
    """Each failing test the runners in ``text`` reported, in order and once each."""
    reader = _Reader()
    for raw in text.splitlines():
        line = _ANSI.sub("", raw).rstrip()
        package = None
        if prefix := _PNPM.match(line):
            package, line = prefix[1], line[prefix.end() :]
        reader.read(line, package)
    return reader.tests()


class _Reader:
    """What a log's lines have said so far: the cargo binary running and whether a CTest or
    node:test list of failures is open."""

    def __init__(self) -> None:
        self.found: dict[str, None] = {}
        self.binary: str | None = None
        self.ctest = False
        self.summary = False  # Inside node:test's "failing tests:" list.
        self.location: str | None = None
        self.leaves: dict[str, None] = {}  # node:test's listed leaves.
        self.marked: dict[str, None] = {}  # ✖ and not ok lines, for a log without that list.
        self.suites: set[str] = set()

    def tests(self) -> list[str]:
        node = self.leaves or {name: None for name in self.marked if name not in self.suites}
        return [*self.found, *(name for name in node if name not in self.found)]

    def read(self, line: str, package: str | None) -> None:
        if self.summary and self._summary(line):
            return
        if self.ctest:
            if row := _CTEST_ROW.match(line):
                self.found[f"ctest: {row[1]}"] = None
                return
            self.ctest = False
        if not self._cargo(line):
            self._other(line, package)

    def _summary(self, line: str) -> bool:
        """Whether ``line`` belongs to node:test's list: ``test at <where>``, the leaf, then its
        indented diagnostics."""
        if where := _NODE_LOCATION.match(line):
            self.location = where[1]
            return True
        if self.location and (leaf := _NODE_FAILED.match(line)) and not line.startswith(" "):
            self.leaves[f"{self.location}: {leaf[1]}"] = None
            self.location = None
            return True
        if not line or line.startswith(" "):
            return True
        self.summary = False
        return False

    def _cargo(self, line: str) -> bool:
        if running := _CARGO_RUNNING.match(line):
            self.binary = f"{running[2]} {running[1]}"
        elif doctests := _CARGO_DOCTESTS.match(line):
            self.binary = f"{doctests[1]} doc-tests"
        elif cargo := _CARGO_FAILED.match(line):
            self.found[f"{self.binary}: {cargo[1]}" if self.binary else cargo[1]] = None
        else:
            return False
        return True

    def _other(self, line: str, package: str | None) -> None:
        within = f"{package}/" if package else ""
        if _CTEST_HEADER.match(line):
            self.ctest = True
        elif _NODE_SUMMARY.match(line):
            self.summary, self.location = True, None
        elif _SUMMARY_FAIL.match(line):
            return
        elif vitest := _VITEST_FAILED.match(line):
            project, file, rest = vitest[1], vitest[2], vitest[3].strip()
            ran = rest and not rest.startswith("[")
            name = f"{within}{file} {rest}" if ran else f"{within}{file} (the file failed to run)"
            self.found[f"{name} [{project.strip()}]" if project else name] = None
        elif pytest := _PYTEST_FAILED.match(line):
            self.found[f"{within}{pytest[1]}"] = None
        elif playwright := _PLAYWRIGHT_FAILED.match(line):
            self.found[playwright[1]] = None
        elif suite := _NODE_SUITE.match(line):
            self.suites.add(suite[1])
        elif node := _NODE_FAILED.match(line):
            if not _NOT_A_TEST.match(node[1]):
                self.marked[node[1]] = None
        elif (tap := _TAP_FAILED.match(line)) and not _TAP_DIRECTIVE.search(tap[1]):
            self.marked[tap[1]] = None


#: ``pnpm verify``'s line opening a step's output (``[verify] <name>``), and its summary rows.
_VERIFY_LINE = re.compile(r"^\[verify\] (.+?)\s*$")
_VERIFY_SUMMARY = "summary"
_SUMMARY_ROW = re.compile(r"^\s*(pass|FAIL)\s+\d+s\s+(.+?)\s*$")


def failing_tests_by_step(text: str) -> dict[str, tuple[str, ...]]:
    """Failing test names grouped by failed ``pnpm verify`` step in ``text``, in summary order.

    Reads the last ``[verify] summary`` block in ``text``, splits its output into ``[verify]``
    step sections using the same step-matching rule as :func:`other_failures`, and extracts
    failing test names per failed step. Returns an empty dict when ``text`` has no summary or no
    failed step names a test.
    """
    lines = [_ANSI.sub("", raw).rstrip() for raw in text.splitlines()]
    run, failed, names = _last_run(lines)
    grouped: dict[str, tuple[str, ...]] = {}
    for name in failed:
        tests = failing_tests("\n".join(_step_output(run, name, names)))
        if tests:
            grouped[name] = tuple(tests)
    return grouped


def other_failures(text: str, exit_code: int | None = None) -> list[str]:
    """Why the run in ``text`` failed, other than its tests, in the order found; empty when only
    tests failed, or when ``exit_code`` is 0 (the run passed, whatever its log says).

    - The disk was full: ``disk_full``'s line.
    - A ``pnpm verify`` step failed and its output named no failing test: a lint, a type check,
      a build, a suite that could not start. Its output is the lines from its ``[verify] <name>``
      line (``[verify] check (ci.yml): ...`` for the check, which prints no line of its own when
      it starts) to the next step's; its name is the summary's. Only the last run in the log
      counts, from the end of the summary before it to its own.
    - The run exited non-zero (``exit_code``) and nothing above or among the tests says why.

    ``text`` is one stream: ``pnpm verify`` writes its ``[verify]`` lines to stderr and each step
    writes to stdout, so stdout and stderr read apart and joined put every test outside its step.
    A step that named a failing test and also failed for another reason (a test file that would
    not import beside one that failed) reads as tests only, and so do two steps of one name when
    either named a test: a log cannot tell them apart.
    """
    if exit_code == 0:
        return []
    reasons: list[str] = []
    if full := disk_full(text):
        reasons.append(f"the disk is full: {full}")
    lines = [_ANSI.sub("", raw).rstrip() for raw in text.splitlines()]
    run, failed, names = _last_run(lines)
    for name in failed:
        if not failing_tests("\n".join(_step_output(run, name, names))):
            reasons.append(f"{name}: failed and named no failing test")
    if exit_code is not None and not reasons and not failing_tests(text):
        reasons.append(f"the run exited {exit_code} and named no failing test")
    return reasons


def _last_run(lines: list[str]) -> tuple[list[str], list[str], list[str]]:
    """The last ``pnpm verify`` run in ``lines``: its output (from the end of the summary before
    it), the steps its summary lists as failed (each name once) and every step it lists."""
    summaries = [n for n, line in enumerate(lines) if _is_summary(line)]
    if not summaries:
        return [], [], []
    last = summaries[-1]
    failed: dict[str, None] = {}
    names: list[str] = []
    for line in lines[last + 1 :]:
        if row := _SUMMARY_ROW.match(line):
            names.append(row[2])
            if row[1] == "FAIL":
                failed[row[2]] = None
        elif line.strip():
            break
    first = summaries[-2] + 1 if len(summaries) > 1 else 0
    return lines[first:last], list(failed), names


def _is_summary(line: str) -> bool:
    return bool((verify := _VERIFY_LINE.match(line)) and verify[1] == _VERIFY_SUMMARY)


def _step_output(lines: list[str], name: str, names: list[str]) -> list[str]:
    """The lines of step ``name``'s output in one run: from the ``[verify]`` line that opens it
    to the line that opens another step."""
    output: list[str] = []
    current: str | None = None
    for line in lines:
        if (verify := _VERIFY_LINE.match(line)) and (
            opened := _step_named(verify[1], names)
        ) is not None:
            current = opened
        if current == name:
            output.append(line)
    return output


def _step_named(text: str, names: list[str]) -> str | None:
    """The step a ``[verify] <text>`` line opens: the longest name it is, or that it starts
    followed by ``": "``; None for the plan's other lines."""
    opened = [n for n in names if text == n or text.startswith(f"{n}: ")]
    return max(opened, key=len) if opened else None
