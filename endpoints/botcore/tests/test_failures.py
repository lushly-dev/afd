"""The failing-test reader in core (lushly-dev/afd#3182, moved from botcore-factory, #1607) and
``failing_tests_read``, its entry for the factory's lane, the gate-outcome commands and the
proof a finding's check needs."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

from botcore.cli import cli
from botcore.commands import failing_tests_read
from botcore.context import ExecutionContext, use_context
from botcore.failures import disk_full, failing_tests, failing_tests_by_step, other_failures

#: One run of ``pnpm verify --keep-going`` with every runner failing (lushly-dev/afd#1607), in
#: their real formats (several from archived lane logs).
MULTI_FAILURE_LOG = "\n".join(
    [
        "[verify] umbel.yml: cargo test --no-fail-fast --locked",
        "     Running tests/cli.rs (target/debug/deps/cli-1a2b3c4d5e6f7a8b)",
        "test runs_are_byte_for_byte ... FAILED",
        "test help_lists_commands ... ok",
        "     Running unittests src/lib.rs (target/debug/deps/umbel_store-aa11bb22cc33dd44)",
        "test tests::a ... FAILED",
        "     Running unittests src/lib.rs (target/debug/deps/umbel_host-ee55ff66aa77bb88)",
        "test tests::a ... FAILED",
        "   Doc-tests afd",
        "test src/clock.rs - clock::fixed_clock (line 233) ... FAILED",
        "error: 4 targets failed:",
        "packages/core test:  FAIL  src/result.test.ts > CommandResult > keeps metadata",
        "packages/auth test:  FAIL  src/react.test.ts [ src/react.test.ts ]",
        "packages/x test:  ✓ src/other.test.ts > a failed restart stays a failure",
        " FAIL  |chromium| src/data-grid/violet-data-grid.spec.ts > violet-data-grid > recycles",
        "FAILED tests/test_lane.py::test_ejects - AssertionError: assert 1 == 2",
        "FAILED tests/test_state.py::test_ids[a b/c] - KeyError",
        "ERROR tests/test_world.py::test_setup - RuntimeError: no world",
        "▶ a suite",
        "  ✖ same (1.1ms)",
        "✖ a suite (2.0ms)",
        "✖ failing tests:",
        "",
        "test at scripts/a.test.mjs:3:3",
        "✖ same (1.1ms)",
        "  AssertionError [ERR_ASSERTION]: no",
        "",
        "test at scripts/b.test.mjs:9:3",
        "✖ same (0.4ms)",
        "✖ 3 problems (3 errors, 0 warnings)",
        "The following tests FAILED:",
        "\t  2 - afd_cpp_registry (Failed)",
        "Errors while running CTest",
        "  1) [chromium] › tests/grid.spec.ts:12:3 › grid › scrolls ─────────────",
        "[verify] summary",
        "  FAIL  40s  check (ci.yml)",
        "  FAIL  612s  umbel.yml: cargo test --no-fail-fast --locked",
    ]
)
EVERY_FAILURE = [
    "cli tests/cli.rs: runs_are_byte_for_byte",
    "umbel_store src/lib.rs: tests::a",
    "umbel_host src/lib.rs: tests::a",
    "afd doc-tests: src/clock.rs - clock::fixed_clock (line 233)",
    "packages/core/src/result.test.ts > CommandResult > keeps metadata",
    "packages/auth/src/react.test.ts (the file failed to run)",
    "src/data-grid/violet-data-grid.spec.ts > violet-data-grid > recycles [chromium]",
    "tests/test_lane.py::test_ejects",
    "tests/test_state.py::test_ids[a b/c]",
    "tests/test_world.py::test_setup",
    "ctest: afd_cpp_registry",
    "[chromium] › tests/grid.spec.ts:12:3 › grid › scrolls",
    "scripts/a.test.mjs:3:3: same",
    "scripts/b.test.mjs:9:3: same",
]

#: ``pnpm verify`` as it prints: the plan, then each step's ``[verify]`` line and output (the
#: check prints none of its own), then the summary. The check failed on a lint, the tests on a
#: named test, and the build named nothing.
VERIFY_LOG = "\n".join(
    [
        "[verify] check (ci.yml): affected packages: packages/core",
        "[verify] python.yml (python/ changed)",
        "           (python) uv run pytest",
        "[verify] botcore.yml (endpoints/botcore changed)",
        "           (endpoints/botcore) uv run mypy src",
        "packages/core lint: src/a.ts:3:1 lint/style/useConst  FIXABLE",
        "packages/core lint: ✖ 1 problem (1 error, 0 warnings)",
        "",
        "[verify] python.yml: uv run pytest",
        "FAILED tests/test_a.py::test_b - AssertionError",
        "",
        "[verify] botcore.yml: uv run mypy src",
        "src/x.py:1: error: Name 'y' is not defined  [name-defined]",
        "",
        "[verify] summary",
        "  FAIL  40s  check (ci.yml)",
        "  FAIL  12s  python.yml: uv run pytest",
        "  FAIL  9s  botcore.yml: uv run mypy src",
    ]
)


# ── The reader, as the factory's lane has called it since #1607 ──────────────


def test_failing_tests_reads_every_runner_s_failures_once():
    assert failing_tests(MULTI_FAILURE_LOG) == EVERY_FAILURE
    # Without node:test's list: its ✖ lines, not suites; TAP's not ok, not a TODO.
    node = "▶ s\n  ✖ a (1.2ms)\n✖ s (2ms)\n✔ b\nnot ok 3 - c\nnot ok 4 - d # TODO later"
    assert failing_tests(node) == ["a", "c"]
    # A suite that failed without naming a test (a lint) names none here.
    assert failing_tests("  FAIL  3s  check (ci.yml)\nFAIL x\n✖ 2 problems") == []


@pytest.mark.parametrize(
    "line",
    [
        "✗ maps ENOSPC to a friendly message",
        "tests/test_fs.py::test_write[ENOSPC] PASSED",
        "_____ test_runs_out_of_disk[No space left on device] _____",
        "FAIL src/errors.test.ts > maps ENOSPC",
        "test disk::full_is_reported ... FAILED (No space left on device)",
    ],
)
def test_a_test_named_for_a_full_disk_is_not_read_as_one(line):
    assert disk_full(f"{line}\nAssertionError: expected 1") is None


def test_a_full_disk_is_read_from_the_whole_log_and_through_pnpm_prefixes():
    noise = "\n".join(f"line {n}" for n in range(500))
    full = "packages/x test: error: ENOSPC: no space left on device, write"
    assert disk_full(f"{full}\n{noise}") == "error: ENOSPC: no space left on device, write"


# ── Why else a run failed ────────────────────────────────────────────────────


def test_a_verify_step_that_named_no_test_is_another_reason():
    assert failing_tests(VERIFY_LOG) == ["tests/test_a.py::test_b"]
    assert other_failures(VERIFY_LOG) == [
        "check (ci.yml): failed and named no failing test",
        "botcore.yml: uv run mypy src: failed and named no failing test",
    ]


def test_every_failure_of_a_step_with_named_tests_reads_as_tests():
    # The cargo step named its tests; the check printed no [verify] line, so it named none.
    assert other_failures(MULTI_FAILURE_LOG) == ["check (ci.yml): failed and named no failing test"]
    tests_only = MULTI_FAILURE_LOG.replace("  FAIL  40s  check (ci.yml)", "  pass  40s  check")
    assert other_failures(tests_only, exit_code=1) == []


def test_a_step_that_passed_is_no_reason_and_the_last_summary_counts():
    passed = VERIFY_LOG.replace("FAIL  9s  botcore", "pass  9s  botcore")
    assert other_failures(passed) == ["check (ci.yml): failed and named no failing test"]
    # A summary printed again (a run resumed in one log) replaces the earlier one.
    again = f"{VERIFY_LOG}\n\n[verify] summary\n  pass  40s  check (ci.yml)\n"
    assert other_failures(again) == []


def test_a_full_disk_is_a_reason_even_beside_failing_tests():
    log = "FAILED tests/test_a.py::test_b\nOSError: [Errno 28] No space left on device"
    assert other_failures(log) == ["the disk is full: OSError: [Errno 28] No space left on device"]


def test_the_exit_code_says_a_run_passed_or_failed_for_a_reason_its_log_does_not_show():
    assert other_failures("error: could not compile `afd`", exit_code=101) == [
        "the run exited 101 and named no failing test"
    ]
    assert other_failures("error: could not compile `afd`") == []
    assert other_failures("FAILED tests/test_a.py::test_b", exit_code=1) == []
    # A passing run gives no reason, whatever its log says.
    assert other_failures(VERIFY_LOG, exit_code=0) == []
    assert other_failures("No space left on device", exit_code=0) == []


def test_colour_codes_do_not_hide_a_step():
    coloured = VERIFY_LOG.replace("[verify]", "\x1b[2m[verify]").replace("FAIL ", "\x1b[31mFAIL ")
    assert other_failures(coloured) == other_failures(VERIFY_LOG)


def test_the_plan_a_sweep_line_and_what_follows_the_summary_open_no_step():
    """The check's output runs on past the plan's lines and a rust-sweep line, a test it names
    is its own, and what pnpm prints after the summary is no step's."""
    log = "\n".join(
        [
            "[verify] check (ci.yml): affected packages: packages/core",
            "[verify] umbel.yml (endpoints/umbel changed)",
            "           cargo test --locked",
            "[verify] rust-sweep: freed 2 GB",
            "packages/core test:  FAIL  src/a.test.ts > parses",
            "",
            "[verify] umbel.yml: cargo test --locked",
            "error[E0425]: cannot find value `x` in this scope",
            "",
            "[verify] summary",
            "  FAIL  40s  check (ci.yml)",
            "  FAIL  80s  umbel.yml: cargo test --locked",
            " ELIFECYCLE  Command failed with exit code 1.",
            "FAILED tests/test_late.py::test_after_the_summary",
        ]
    )
    step = "umbel.yml: cargo test --locked"
    assert other_failures(log) == [f"{step}: failed and named no failing test"]


def test_a_step_line_opens_the_longest_name_it_matches():
    log = "\n".join(
        [
            "[verify] ci.yml: pnpm test",
            "packages/core test:  FAIL  src/a.test.ts > parses",
            "[verify] ci.yml: pnpm test: e2e",
            "error: the browser did not start",
            "[verify] summary",
            "  FAIL  4s  ci.yml: pnpm test",
            "  FAIL  9s  ci.yml: pnpm test: e2e",
        ]
    )
    assert other_failures(log) == ["ci.yml: pnpm test: e2e: failed and named no failing test"]


def test_two_steps_of_one_name_give_one_reason():
    # Two directories' `cargo fmt --all --check` share a summary name, which leaves out cwd.
    step = "umbel.yml: cargo fmt --all --check"
    log = f"[verify] {step}\nDiff in a.rs\n[verify] {step}\nDiff in b.rs\n"
    log += f"[verify] summary\n  FAIL  1s  {step}\n  FAIL  1s  {step}"
    assert other_failures(log) == [f"{step}: failed and named no failing test"]


def test_only_the_last_run_in_a_log_counts():
    """A test the first run named does not hide the lint that failed the second run."""
    first = "[verify] check (ci.yml): x\nFAILED tests/test_a.py::test_b\n"
    first += "[verify] summary\n  FAIL  3s  check (ci.yml)\n"
    second = "[verify] check (ci.yml): x\nsrc/a.ts:1:1 lint/style/useConst\n"
    second += "[verify] summary\n  FAIL  3s  check (ci.yml)\n"
    assert other_failures(first) == []
    assert other_failures(first + second) == ["check (ci.yml): failed and named no failing test"]


def test_failing_tests_by_step_matches_other_failures_rules():
    assert failing_tests_by_step(VERIFY_LOG) == {
        "python.yml: uv run pytest": ("tests/test_a.py::test_b",),
    }
    # Step headers only match exact name or `<name>: ` (matching other_failures).
    strict = "\n".join(
        [
            "[verify] test extra",
            "FAILED tests/test_wrong.py::test_a",
            "[verify] test:nospace",
            "FAILED tests/test_wrong.py::test_b",
            "[verify] test: real",
            "FAILED tests/test_ok.py::test_c",
            "[verify] summary",
            "  FAIL  1s  test",
        ]
    )
    assert failing_tests_by_step(strict) == {"test": ("tests/test_ok.py::test_c",)}
    assert failing_tests_by_step("no summary here") == {}


# ── failing_tests_read ───────────────────────────────────────────────────────


async def test_the_command_reads_text_and_a_file_alike(tmp_path: Path):
    log = tmp_path / "verify.log"
    log.write_bytes(VERIFY_LOG.encode() + b"\n\xff not utf-8\n")
    by_text = await failing_tests_read(text=VERIFY_LOG, exit_code=1)
    by_path = await failing_tests_read(path=str(log), exit_code=1)
    assert by_text.success and by_path.success
    assert (
        by_text.data
        == by_path.data
        == {
            "tests": ["tests/test_a.py::test_b"],
            "count": 1,
            "other_failure": True,
            "reasons": [
                "check (ci.yml): failed and named no failing test",
                "botcore.yml: uv run mypy src: failed and named no failing test",
            ],
            "exit_code": 1,
        }
    )


async def test_only_tests_is_no_other_failure():
    result = await failing_tests_read(text="FAILED tests/test_a.py::test_b - E", exit_code=1)
    assert result.success
    assert result.data["tests"] == ["tests/test_a.py::test_b"]
    assert result.data["other_failure"] is False and result.data["reasons"] == []


@pytest.mark.parametrize("given", [{}, {"text": "x", "path": "y"}])
async def test_the_log_is_given_one_way(given):
    result = await failing_tests_read(**given)
    assert not result.success
    assert result.error.code == "INVALID_INPUT"
    assert result.error.suggestion


async def test_a_missing_file_is_named(tmp_path: Path):
    result = await failing_tests_read(path=str(tmp_path / "gone.log"))
    assert not result.success
    assert result.error.code == "FILE_NOT_FOUND"
    assert "gone.log" in result.error.message and result.error.suggestion


async def test_an_unreadable_file_is_a_refusal_not_a_crash(tmp_path: Path, monkeypatch):
    log = tmp_path / "locked.log"
    log.write_text("FAILED tests/test_a.py::test_b\n", encoding="utf-8")

    def denied(self: Path) -> bytes:
        raise PermissionError(13, "Permission denied", str(self))

    monkeypatch.setattr(Path, "read_bytes", denied)
    result = await failing_tests_read(path=str(log))
    assert not result.success
    assert result.error.code == "FILE_UNREADABLE"
    assert "Permission denied" in result.error.message and result.error.suggestion


async def test_a_managed_call_reads_only_inside_its_target(tmp_path: Path):
    (tmp_path / "run.log").write_text("not ok 1 - parses\n", encoding="utf-8")
    (tmp_path.parent / f"{tmp_path.name}-outside.log").write_text(
        "not ok 1 - x\n", encoding="utf-8"
    )
    with use_context(ExecutionContext(workspace=tmp_path)):
        inside = await failing_tests_read(path="run.log")
        outside = await failing_tests_read(path=f"../{tmp_path.name}-outside.log")
    assert inside.success and inside.data["tests"] == ["parses"]
    assert not outside.success and outside.error.code == "PATH_OUTSIDE_TARGET"


# ── The command line, as the proof calls it from Node ────────────────────────


def test_the_command_line_reads_standard_input_and_a_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    # The CLI runs each command on a host targeting the workspace, which a --file must be in.
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    monkeypatch.chdir(tmp_path)
    runner = CliRunner()
    piped = runner.invoke(cli, ["failing-tests-read", "--json", "--exit-code", "1"], VERIFY_LOG)
    assert piped.exit_code == 0, piped.output
    body = json.loads(piped.output)
    assert body["success"] and body["data"]["tests"] == ["tests/test_a.py::test_b"]
    log = tmp_path / "run.log"
    log.write_text(VERIFY_LOG, encoding="utf-8")
    named = runner.invoke(cli, ["failing-tests-read", "--json", "--file", str(log)])
    assert named.exit_code == 0, named.output
    assert json.loads(named.output)["data"]["reasons"] == body["data"]["reasons"]


def test_the_command_line_refuses_a_missing_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(
        cli, ["failing-tests-read", "--json", "--file", str(tmp_path / "gone.log")]
    )
    assert result.exit_code == 1
    assert json.loads(result.output)["error"]["code"] == "FILE_NOT_FOUND"


def test_a_relative_file_is_the_shells_not_the_workspace_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """From a subfolder, --file run.log is that folder's run.log, as it was before the CLI
    ran on a host whose target is the workspace root."""
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "run.log").write_text("FAILED tests/test_root.py::test_at_root\n", encoding="utf-8")
    sub = tmp_path / "sub"
    sub.mkdir()
    (sub / "run.log").write_text(VERIFY_LOG, encoding="utf-8")
    monkeypatch.chdir(sub)
    result = CliRunner().invoke(cli, ["failing-tests-read", "--json", "--file", "run.log"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["data"]["tests"] == ["tests/test_a.py::test_b"]


def test_a_terminal_with_no_file_is_refused_as_a_result(monkeypatch: pytest.MonkeyPatch):
    import botcore.cli as cli_module

    class Terminal:
        def isatty(self) -> bool:
            return True

    monkeypatch.setattr(cli_module.sys, "stdin", Terminal())
    assert cli_module._stdin_log() == {}  # a terminal holds no log to read
    # CliRunner swaps in its own standard input, so stand in for the terminal there too.
    monkeypatch.setattr(cli_module, "_stdin_log", lambda: {})
    result = CliRunner().invoke(cli, ["failing-tests-read", "--json"])
    assert result.exit_code == 1
    error = json.loads(result.output)["error"]
    assert error["code"] == "INVALID_INPUT"
    # A command-line caller can type neither text nor path: name what they can use.
    assert "--file" in error["suggestion"] and "standard input" in error["suggestion"]


def test_a_real_process_reads_its_piped_log():
    """What the proof runs: the module in a child process, the log on its standard input."""
    done = subprocess.run(
        [sys.executable, "-m", "botcore", "failing-tests-read", "--json"],
        input=MULTI_FAILURE_LOG.encode(),
        capture_output=True,
        timeout=120,
        check=False,
    )
    assert done.returncode == 0, done.stderr.decode()
    data = json.loads(done.stdout)["data"]
    assert data["tests"] == EVERY_FAILURE
    assert data["count"] == len(EVERY_FAILURE)
    assert data["reasons"] == ["check (ci.yml): failed and named no failing test"]
