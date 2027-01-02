"""Cross-platform utilities for subprocess execution and path operations.

Abstracts OS differences and provides typed return models for command execution,
file discovery, OS detection, path normalization, and temporary directories.

Example:
    >>> from afd.platform import exec_command, is_exec_error
    >>> result = await exec_command(["git", "status"])
    >>> if not is_exec_error(result):
    ...     print(result.stdout)

    >>> from afd.platform import find_up
    >>> path = find_up("pyproject.toml")
    >>> if path:
    ...     print("Found at:", path)
"""

import asyncio
import contextlib
import os
import platform
import signal
import subprocess
import sys
import tempfile
from enum import Enum
from pathlib import Path

from pydantic import BaseModel, Field

# ═══════════════════════════════════════════════════════════════════════════════
# PLATFORM CONSTANTS
# ═══════════════════════════════════════════════════════════════════════════════

is_windows: bool = sys.platform == "win32"
"""Whether the current platform is Windows."""

is_mac: bool = sys.platform == "darwin"
"""Whether the current platform is macOS."""

is_linux: bool = sys.platform.startswith("linux")
"""Whether the current platform is Linux."""


# ═══════════════════════════════════════════════════════════════════════════════
# OS INFO
# ═══════════════════════════════════════════════════════════════════════════════


class OsInfo(BaseModel):
    """Operating system capability detection flags.

    Attributes:
        name: OS name (e.g., "Linux", "Darwin", "Windows").
        version: OS version string.
        arch: CPU architecture (e.g., "x86_64", "arm64").
        is_windows: Whether the current platform is Windows.
        is_mac: Whether the current platform is macOS.
        is_linux: Whether the current platform is Linux.
        has_symlinks: Whether the OS supports symbolic links.
        path_separator: The OS path separator character.

    Example:
        >>> info = get_os_info()
        >>> info.is_linux
        True
    """

    name: str
    version: str
    arch: str
    is_windows: bool
    is_mac: bool
    is_linux: bool
    has_symlinks: bool
    path_separator: str


def get_os_info() -> OsInfo:
    """Detect OS capabilities and return structured info.

    Returns:
        An OsInfo instance with platform details.

    Example:
        >>> info = get_os_info()
        >>> info.name in ("Linux", "Darwin", "Windows")
        True
    """
    return OsInfo(
        name=platform.system(),
        version=platform.version(),
        arch=platform.machine(),
        is_windows=is_windows,
        is_mac=is_mac,
        is_linux=is_linux,
        has_symlinks=os.name != "nt" or _check_windows_symlink_support(),
        path_separator=os.sep,
    )


def _check_windows_symlink_support() -> bool:
    """Check if Windows supports symlinks (requires elevated privileges)."""
    try:
        tmp = Path(tempfile.mkdtemp())
        target = tmp / "target"
        target.mkdir()
        link = tmp / "link"
        link.symlink_to(target)
        link.unlink()
        target.rmdir()
        tmp.rmdir()
        return True
    except OSError:
        return False


# ═══════════════════════════════════════════════════════════════════════════════
# EXEC TYPES AND ERROR CODES
# ═══════════════════════════════════════════════════════════════════════════════


class ExecErrorCode(str, Enum):  # noqa: UP042
    """Error codes for exec_command() failures.

    Attributes:
        TIMEOUT: Process exceeded timeout.
        SIGNAL: Process was killed by a signal.
        EXIT_CODE: Process exited with non-zero exit code.
        SPAWN_FAILED: Failed to spawn the process.
    """

    TIMEOUT = "TIMEOUT"
    SIGNAL = "SIGNAL"
    EXIT_CODE = "EXIT_CODE"
    SPAWN_FAILED = "SPAWN_FAILED"


DEFAULT_EXEC_TIMEOUT_MS = 300_000
"""Timeout (5 minutes) that exec_command() applies when ExecOptions.timeout is unset."""


class ExecOptions(BaseModel):
    """Options for cross-platform command execution.

    Attributes:
        cwd: Working directory for the command.
        timeout: Timeout in milliseconds. Defaults to DEFAULT_EXEC_TIMEOUT_MS
            (5 minutes); the process is killed when it expires.
        debug: Enable debug logging of commands (default: False).
        env: Environment variables to merge with os.environ.

    Example:
        >>> opts = ExecOptions(cwd="/tmp", timeout=5000, debug=True)
    """

    cwd: str | None = None
    timeout: int | None = Field(default=None, gt=0)
    debug: bool = False
    env: dict[str, str] | None = None


class ExecResult(BaseModel):
    """Result from exec_command() with error codes for observability.

    Attributes:
        stdout: Standard output (trimmed).
        stderr: Standard error (trimmed).
        exit_code: Process exit code.
        error_code: Error code if failed, None if success.
        duration_ms: Duration in milliseconds.

    Example:
        >>> result = ExecResult(stdout="hello", stderr="", exit_code=0, duration_ms=42)
        >>> is_exec_error(result)
        False
    """

    stdout: str
    stderr: str
    exit_code: int
    error_code: ExecErrorCode | None = None
    duration_ms: float


def create_exec_result(
    stdout: str,
    stderr: str,
    exit_code: int,
    duration_ms: float,
    error_code: ExecErrorCode | None = None,
) -> ExecResult:
    """Factory function for ExecResult.

    Args:
        stdout: Standard output (trimmed).
        stderr: Standard error (trimmed).
        exit_code: Process exit code.
        duration_ms: Duration in milliseconds.
        error_code: Error code if failed.

    Returns:
        An ExecResult instance.

    Example:
        >>> result = create_exec_result("ok", "", 0, 15.5)
        >>> result.exit_code
        0
    """
    return ExecResult(
        stdout=stdout,
        stderr=stderr,
        exit_code=exit_code,
        duration_ms=duration_ms,
        error_code=error_code,
    )


def is_exec_error(result: ExecResult) -> bool:
    """Type guard: check if ExecResult indicates an error.

    Args:
        result: An ExecResult to check.

    Returns:
        True if the result has an error code.

    Example:
        >>> result = create_exec_result("", "fail", 1, 10, ExecErrorCode.EXIT_CODE)
        >>> is_exec_error(result)
        True
    """
    return result.error_code is not None


# ═══════════════════════════════════════════════════════════════════════════════
# EXEC FUNCTION
# ═══════════════════════════════════════════════════════════════════════════════


async def exec_command(
    cmd: list[str],
    options: ExecOptions | None = None,
) -> ExecResult:
    """Execute a command asynchronously with cross-platform support.

    Timeout and cancellation stop the running command and its descendants.
    Once a launcher exits, its children can no longer be distinguished from
    processes that detached intentionally, so they are left running.

    Args:
        cmd: Command as list of strings [command, ...args].
        options: Execution options (cwd, timeout, env, debug).

    Returns:
        An ExecResult with stdout, stderr, exit_code, duration_ms, and error_code.

    Example:
        >>> result = await exec_command(["echo", "hello"])
        >>> result.stdout
        'hello'
        >>> result.exit_code
        0
    """
    opts = options or ExecOptions()

    if not cmd:
        return create_exec_result(
            "", "Command must be a non-empty list", 1, 0.0, ExecErrorCode.SPAWN_FAILED
        )

    if opts.debug:
        # stderr: stdout may carry a stdio JSON-RPC stream.
        print(f"[exec] {' '.join(cmd)}", file=sys.stderr)

    env = None
    if opts.env:
        env = {**os.environ, **opts.env}

    loop = asyncio.get_running_loop()
    start_time = loop.time()
    timeout_ms = opts.timeout if opts.timeout is not None else DEFAULT_EXEC_TIMEOUT_MS

    try:
        process = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=opts.cwd,
            env=env,
        )

        try:
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                process.communicate(),
                timeout=timeout_ms / 1000.0,
            )
        except asyncio.CancelledError:
            await _kill_tree(process)
            raise
        except TimeoutError:
            duration_ms = (loop.time() - start_time) * 1000
            await _kill_tree(process)
            return create_exec_result("", "", 1, duration_ms, ExecErrorCode.TIMEOUT)
        finally:
            # On a timeout, and when the awaiting task is cancelled (as a batch
            # deadline does), the child must not outlive the call.
            await _kill_and_reap(process)

        duration_ms = (loop.time() - start_time) * 1000
        stdout = stdout_bytes.decode("utf-8", errors="replace").strip()
        stderr = stderr_bytes.decode("utf-8", errors="replace").strip()
        exit_code = process.returncode or 0

        if exit_code != 0:
            return create_exec_result(
                stdout,
                stderr,
                exit_code,
                duration_ms,
                ExecErrorCode.SIGNAL
                if exit_code < 0 and not is_windows
                else ExecErrorCode.EXIT_CODE,
            )

        return create_exec_result(stdout, stderr, exit_code, duration_ms)

    except OSError as e:  # includes FileNotFoundError and PermissionError
        duration_ms = (loop.time() - start_time) * 1000
        return create_exec_result("", str(e), 1, duration_ms, ExecErrorCode.SPAWN_FAILED)


def _process_children() -> dict[int, list[int]]:
    """Snapshot parent links without moving the command out of Ctrl+C's group."""
    children: dict[int, list[int]] = {}
    if is_linux:
        # Minimal Linux images may lack ps. Names in stat can contain ')' and spaces.
        for entry in Path("/proc").iterdir():
            if entry.name.isdecimal():
                with contextlib.suppress(OSError, IndexError, ValueError):
                    stat = (entry / "stat").read_bytes()
                    parent = int(stat.rsplit(b")", 1)[1].split()[1])
                    children.setdefault(parent, []).append(int(entry.name))
    else:
        rows = subprocess.check_output(["/bin/ps", "-A", "-o", "pid=,ppid="], timeout=10)
        for row in rows.splitlines():
            with contextlib.suppress(ValueError):
                pid, parent = map(int, row.split())
                children.setdefault(parent, []).append(pid)
    return children


async def _kill_tree(process: asyncio.subprocess.Process) -> None:
    """Stop descendants before reaping the direct child, which remains the fallback."""
    if process.returncode is not None:
        return
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        if sys.platform == "win32":
            root = os.environ.get("SYSTEMROOT") or os.environ.get("WINDIR")
            if not root:
                return
            await asyncio.to_thread(
                subprocess.run,
                [
                    str(Path(root) / "System32" / "taskkill.exe"),
                    "/T",
                    "/F",
                    "/PID",
                    str(process.pid),
                ],
                capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW,
                timeout=10,
            )
            return

        children = await asyncio.to_thread(_process_children)
        if process.returncode is not None:
            return
        # Kill parents first so a waiting script cannot advance to its next command.
        process.kill()
        pending = [process.pid]
        seen = set(pending)
        while pending:
            for pid in children.get(pending.pop(), []):
                if pid not in seen:
                    seen.add(pid)
                    pending.append(pid)
                    with contextlib.suppress(OSError):
                        os.kill(pid, signal.SIGKILL)


async def _kill_and_reap(process: "asyncio.subprocess.Process") -> None:
    """Kill a child process that is still running and wait for it to exit."""
    if process.returncode is not None:
        return
    with contextlib.suppress(ProcessLookupError):
        process.kill()
    await process.wait()


# ═══════════════════════════════════════════════════════════════════════════════
# PATH UTILITIES
# ═══════════════════════════════════════════════════════════════════════════════


def find_up(filename: str, cwd: str | None = None) -> str | None:
    """Find a file by walking up parent directories.

    Args:
        filename: Name of file to find.
        cwd: Starting directory (defaults to os.getcwd()).

    Returns:
        Absolute path to the found file, or None if not found.

    Example:
        >>> path = find_up("pyproject.toml")
        >>> path is not None or path is None  # depends on cwd
        True
    """
    current = Path(cwd) if cwd else Path.cwd()
    current = current.resolve()

    while True:
        candidate = current / filename
        if candidate.is_file():
            return str(candidate)

        parent = current.parent
        if parent == current:
            return None
        current = parent


def get_temp_dir() -> str:
    """Get the system temporary directory.

    Returns:
        Path to the system temp directory.

    Example:
        >>> import os
        >>> temp = get_temp_dir()
        >>> os.path.isdir(temp)
        True
    """
    return tempfile.gettempdir()


def normalize_path(path: str) -> str:
    """Normalize a path to use the platform's path separator.

    Args:
        path: Path with potentially mixed separators.

    Returns:
        Path with consistent separators for the current OS.

    Example:
        >>> # On Linux/macOS:
        >>> normalize_path("foo/bar\\\\baz")
        'foo/bar/baz'
    """
    return path.replace("\\", os.sep).replace("/", os.sep)
