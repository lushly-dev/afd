"""``failing_tests_read``: the failing tests a run's log names, and why else it failed.

The entry to ``botcore.failures`` for a caller outside Python: the proof a finding's check needs
runs one check and reads its log through this (``botcore failing-tests-read``), so it never
keeps a copy of the reader (lushly-dev/afd#3182).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from afd import CommandResult, error, success

from botcore.context import current_context
from botcore.failures import failing_tests, other_failures


async def failing_tests_read(
    text: str | None = None,
    path: str | None = None,
    exit_code: int | None = None,
) -> CommandResult[dict[str, Any]]:
    """Read one run's whole log, given as ``text`` or the file at ``path``.

    ``exit_code`` is the run's, when the caller has it: 0 says the run passed, so no other
    reason is given, and any other value with nothing named says it failed for a reason the log
    does not show.
    """
    if (text is None) == (path is None):
        return error(
            "INVALID_INPUT",
            "Give the log as exactly one of text or path (on the command line: standard input "
            "or --file)",
            suggestion="Pass text with the log itself, or path with the file that holds it; on "
            "the command line, pipe the log to standard input or name it with --file",
        )
    log = text if text is not None else _read_log(str(path))
    if isinstance(log, CommandResult):
        return log
    tests = failing_tests(log)
    reasons = other_failures(log, exit_code)
    return success(
        data={
            "tests": tests,
            "count": len(tests),
            "other_failure": bool(reasons),
            "reasons": reasons,
            "exit_code": exit_code,
        }
    )


def _read_log(path: str) -> str | CommandResult[dict[str, Any]]:
    """The log at ``path``, inside a managed call's target when there is one."""
    context = current_context()
    try:
        file = Path(context.resolve_path(path)) if context is not None else Path(path)
    except ValueError as exc:
        return error(
            "PATH_OUTSIDE_TARGET",
            str(exc),
            suggestion="Name a log inside the selected target, or pass its text",
        )
    try:
        if not file.is_file():
            return error(
                "FILE_NOT_FOUND",
                f"No log file at {file}",
                suggestion="Check the path, or pass the log's text instead",
            )
        raw = file.read_bytes()
    except OSError as exc:
        return error(
            "FILE_UNREADABLE",
            f"Could not read the log at {file}: {exc.strerror or exc}",
            suggestion="Check that this user may read the file, or pass the log's text instead",
        )
    # A runner may print bytes that are not UTF-8; one bad byte must not lose the names.
    return raw.decode("utf-8", errors="replace")
