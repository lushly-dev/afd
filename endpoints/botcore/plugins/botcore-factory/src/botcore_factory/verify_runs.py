"""Record failing test names from factory-lane validations in AFD's `verify-runs` record.

When the merge lane runs `pnpm verify`, that command writes `plan`, `step`, `retry` and `end`
lines to `<state>/afd/verify-runs/<owner>/<name>/runs.jsonl`. By passing `AFD_VERIFY_RUN_ID` into
the validation step's environment, the lane binds its own parsed failing test names (extracted
from the job log with `botcore.failures.failing_tests` and `failing_tests_by_step`) to the exact
same `run` id by appending a bounded `failures` line. No command output, log line or file content
is written—only sanitized test and step names—so Phase 3's gate-outcome collector can classify lane
catches on evidence.
"""

from __future__ import annotations

import functools
import json
import os
import re
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from botcore.failures import failing_tests_by_step

RUN_ID_ENV = "AFD_VERIFY_RUN_ID"
STATE_ENV = "AFD_VERIFY_RUNS_STATE"
RECORD_FILE = "runs.jsonl"
VERSION = 1
MAX_TESTS = 200
MAX_STEPS = 50
MAX_NAME_LEN = 300

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_PART = re.compile(r"^[a-z0-9_][a-z0-9._-]{0,99}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]+")
_DEVICES = {
    "con",
    "prn",
    "aux",
    "nul",
    *(f"{port}{n}" for port in ("com", "lpt") for n in range(10)),
}


def repo_parts(repository: str) -> tuple[str, str] | None:
    """`owner/name` as lower-case folder names, or None when invalid for any platform."""
    owner, sep, name = repository.strip().lower().partition("/")
    if not sep or "/" in name:
        return None
    for part in (owner, name):
        if not _PART.fullmatch(part) or part.endswith(".") or part.split(".")[0] in _DEVICES:
            return None
    return owner, name


def runs_file(
    repository: str,
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    home: Path | None = None,
) -> Path | None:
    """Path to `<state>/afd/verify-runs/<owner>/<name>/runs.jsonl`, or None if repo is invalid."""
    parts = repo_parts(repository)
    if parts is None:
        return None
    environ = os.environ if env is None else env
    plat = sys.platform if platform is None else platform
    state = environ.get(STATE_ENV)
    if not state:
        if plat == "win32":
            state = environ.get("LOCALAPPDATA") or str(
                (Path.home() if home is None else home) / "AppData" / "Local"
            )
        else:
            state = environ.get("XDG_STATE_HOME") or str(
                (Path.home() if home is None else home) / ".local" / "state"
            )
    return Path(state, "afd", "verify-runs", *parts, RECORD_FILE)


def sanitize_name(value: object) -> str | None:
    """One-line, control-free, bounded name, or None when empty."""
    if not isinstance(value, str):
        return None
    cleaned = _CONTROL.sub(" ", value).strip()
    if not cleaned:
        return None
    return cleaned[:MAX_NAME_LEN]


def failures_by_step(output: str) -> dict[str, tuple[str, ...]]:
    """Failing test names per failed `pnpm verify` step, delegating to `botcore.failures`."""
    return failing_tests_by_step(output)


def build_failures_line(  # noqa: C901 - bounded sanitization and collision merging
    run_id: str,
    tests: Sequence[str],
    *,
    by_step: Mapping[str, Sequence[str]] | None = None,
    at: str,
) -> dict[str, Any] | None:
    """Build a bounded, sanitized `failures` line for `runs.jsonl`, or None if empty/invalid.

    `tests` is capped at `MAX_TESTS` unique names, `by_step` is capped at `MAX_STEPS` steps and
    `MAX_TESTS` test names across all steps combined (merging collisions after sanitization), and
    `total` counts every unique sanitized test name across `tests` and `by_step` before bounding.
    """
    if not isinstance(run_id, str) or not _UUID.fullmatch(run_id.strip()):
        return None
    normalized_run = run_id.strip().lower()
    unique_tests: list[str] = []
    seen_tests: set[str] = set()
    for raw in tests:
        name = sanitize_name(raw)
        if name and name not in seen_tests:
            seen_tests.add(name)
            unique_tests.append(name)
    cleaned_steps: dict[str, list[str]] = {}
    seen_per_step: dict[str, set[str]] = {}
    step_names_kept = 0
    if by_step:
        for raw_step, step_tests in by_step.items():
            step_name = sanitize_name(raw_step)
            can_add_step = step_name is not None and (
                step_name in cleaned_steps or len(cleaned_steps) < MAX_STEPS
            )
            for raw in step_tests:
                name = sanitize_name(raw)
                if not name:
                    continue
                if name not in seen_tests:
                    seen_tests.add(name)
                    unique_tests.append(name)
                if not can_add_step or step_name is None or step_names_kept >= MAX_TESTS:
                    continue
                step_seen = seen_per_step.setdefault(step_name, set())
                if name in step_seen:
                    continue
                step_seen.add(name)
                cleaned_steps.setdefault(step_name, []).append(name)
                step_names_kept += 1
    if not unique_tests:
        return None
    line: dict[str, Any] = {
        "v": VERSION,
        "kind": "failures",
        "run": normalized_run,
        "at": at,
        "tests": unique_tests[:MAX_TESTS],
        "total": len(unique_tests),
    }
    if cleaned_steps:
        line["by_step"] = cleaned_steps
    return line


def _needs_leading_newline(path: Path) -> bool:
    try:
        with path.open("rb") as reader:
            reader.seek(0, os.SEEK_END)
            size = reader.tell()
            if size <= 0:
                return False
            reader.seek(size - 1)
            return reader.read(1) != b"\n"
    except FileNotFoundError:
        return False


@functools.cache
def _win32_kernel32() -> Any:
    if sys.platform != "win32":
        raise RuntimeError("_win32_kernel32 requires Windows")
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.WriteFile.argtypes = [
        wintypes.HANDLE,
        wintypes.LPCVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
        wintypes.LPVOID,
    ]
    kernel32.WriteFile.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    return kernel32


def _append_bytes(path: Path, payload: bytes) -> None:
    """Append `payload` atomically at EOF on both Windows (Win32 FILE_APPEND_DATA) and POSIX."""
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        kernel32 = _win32_kernel32()
        file_append_data = 0x0004
        synchronize = 0x00100000
        share_all = 0x00000001 | 0x00000002 | 0x00000004
        open_always = 4
        attr_normal = 0x80
        invalid_handle = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(path),
            file_append_data | synchronize,
            share_all,
            None,
            open_always,
            attr_normal,
            None,
        )
        if handle in (None, 0, invalid_handle):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            written = wintypes.DWORD(0)
            if not kernel32.WriteFile(handle, payload, len(payload), ctypes.byref(written), None):
                raise ctypes.WinError(ctypes.get_last_error())
            if written.value != len(payload):
                raise OSError("short write appending failures line")
        finally:
            kernel32.CloseHandle(handle)
        return
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
    fd = os.open(path, flags, 0o666)
    try:
        view = memoryview(payload)
        written_count = 0
        while written_count < len(view):
            n = os.write(fd, view[written_count:])
            if n <= 0:
                raise OSError("short write appending failures line")
            written_count += n
    finally:
        os.close(fd)


def append_failures_line(path: Path, line: dict[str, Any]) -> None:
    """Append one UTF-8 LF-terminated JSON line atomically at EOF."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lead = b"\n" if _needs_leading_newline(path) else b""
    payload = lead + (json.dumps(line, ensure_ascii=False) + "\n").encode("utf-8")
    _append_bytes(path, payload)
