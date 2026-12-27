"""Portability checking — detect hardcoded paths for cross-platform compatibility."""

from __future__ import annotations

import functools
import os
import re
from pathlib import Path

from afd import CommandResult, error, success

from botcore.config import load_config
from botcore.utils.walk import walk_files
from botcore.utils.workspace import display_path, find_workspace, resolve_path

# Cross-platform path patterns
PATH_PATTERNS = {
    "windows_drive": {
        # Lookbehind keeps mid-word colons like `DTSTAMP:\d`, `User:\n`, and
        # regex escapes like `\d:\d` from matching — a real drive letter is a
        # standalone letter, not the tail of an identifier or escape sequence.
        "pattern": re.compile(r'(?<![A-Za-z0-9_\\])["\']?[A-Za-z]:\\[^"\']*["\']?'),
        # portability-ok: the finding's description names the shape it reports
        "description": "Windows absolute path (D:\\...)",
        "severity": "error",
    },
    "windows_users": {
        "pattern": re.compile(r'["\']?C:\\Users\\[^"\'\\]+[^"\']*["\']?', re.IGNORECASE),
        "description": "Windows user home path",
        "severity": "error",
    },
    "unix_home": {
        "pattern": re.compile(r'["\']?/home/[a-zA-Z0-9_-]+[^"\']*["\']?'),
        "description": "Unix home directory path",
        "severity": "error",
    },
    "mac_users": {
        "pattern": re.compile(r'["\']?/Users/[a-zA-Z0-9_-]+[^"\']*["\']?'),
        "description": "macOS user directory path",
        "severity": "error",
    },
    "localhost_port": {
        "pattern": re.compile(r"https?://localhost:\d{4,5}"),
        "description": "Hardcoded localhost URL with port",
        "severity": "warning",
    },
    "127_0_0_1_port": {
        "pattern": re.compile(r"https?://127\.0\.0\.1:\d{4,5}"),
        "description": "Hardcoded 127.0.0.1 URL with port",
        "severity": "warning",
    },
}

DEFAULT_EXCLUDE_PATTERNS = [
    "**/node_modules/**",
    "**/.venv/**",
    "**/__pycache__/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/target/**",
    "**/*.min.js",
    "**/*.min.css",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/*.lock",
]

DEFAULT_ALLOWLIST_PATTERNS = [
    "**/.env.local",
    "**/.env.example",
    "**/test_*.py",
    "**/*_test.py",
    "**/tests/**",
    "**/examples/**",
    "**/fixtures/**",
    "**/*.md",
    "**/AGENTS.md",
    "**/portability.py",
]

# File extensions to check
_CODE_EXTENSIONS = {
    ".py",
    ".js",
    ".ts",
    ".jsx",
    ".tsx",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".html",
    ".css",
    ".scss",
    ".sh",
    ".ps1",
    ".bat",
    ".cmd",
}


@functools.lru_cache(maxsize=256)
def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Translate a POSIX-style glob pattern to a regex where '*' does not cross '/'."""
    i = 0
    n = len(pattern)
    parts: list[str] = ["^"]
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                if i + 2 < n and pattern[i + 2] == "/":
                    parts.append("(?:.+/)?")
                    i += 3
                    continue
                parts.append(".*")
                i += 2
                continue
            parts.append("[^/]*")
            i += 1
        elif ch == "?":
            parts.append("[^/]")
            i += 1
        elif ch == "[":
            j = i + 1
            if j < n and pattern[j] in ("!", "^"):
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:
                parts.append(re.escape(ch))
                i += 1
            else:
                stuff = pattern[i + 1 : j].replace("\\", "\\\\")
                if stuff.startswith("!"):
                    stuff = "^" + stuff[1:]
                elif stuff.startswith("^"):
                    stuff = "\\" + stuff
                parts.append(f"(?!/)([{stuff}])")
                i = j + 1
        else:
            parts.append(re.escape(ch))
            i += 1
    parts.append("$")
    flags = re.IGNORECASE if os.name == "nt" else 0
    return re.compile("".join(parts), flags)


def _matches_glob(path: Path, patterns: list[str]) -> bool:
    """Check if path matches any glob pattern.

    Patterns without a path separator match the file name at any depth;
    patterns containing ``/`` match the full POSIX-formatted path with ``*``
    confined to a single segment.
    """
    path_str = str(path).replace("\\", "/")
    name = path.name
    for pattern in patterns:
        target = name if ("/" not in pattern and "\\" not in pattern) else path_str
        if _glob_to_regex(pattern).match(target) is not None:
            return True
    return False


def _skip_dirs_from_patterns(patterns: list[str]) -> frozenset[str]:
    """Extract literal directory names from ``**/<dir>/**`` exclude patterns for early pruning."""
    skip: set[str] = set()
    for pattern in patterns:
        if pattern.startswith("**/") and pattern.endswith("/**"):
            middle = pattern[3:-3]
            if (
                middle
                and "/" not in middle
                and "\\" not in middle
                and not any(ch in middle for ch in "*?[]")
            ):
                skip.add(middle)
    return frozenset(skip)


async def dev_check_paths(
    path: str | None = None,
    include_warnings: bool = True,
) -> CommandResult[dict]:
    """Scan for hardcoded paths that break cross-platform portability.

    Detects:
    - Windows drive-letter paths, such as a path on drive C or D
    - Unix and macOS home-directory paths, under /home or /Users
    - Hardcoded localhost URLs with ports

    Args:
        path: Directory to scan (defaults to workspace src/)
        include_warnings: Include warning-level issues (localhost URLs)

    Note:
        Directories matching literal ``**/<dir>/**`` exclude patterns are pruned
        before entering them, so ``skipped`` in the returned data counts only
        files excluded or allowlisted after the directory walk.
    """
    ws = find_workspace()
    check_path = resolve_path(path, ws)

    if not check_path.exists():
        return error(
            "PATH_NOT_FOUND",
            f"Path not found: {check_path}",
            suggestion="Verify the path exists or omit to use default src/",
        )

    config = load_config(workspace=ws)
    extra_excludes = config.path_check_exclude
    extra_allowlist = config.path_check_allowlist

    exclude_patterns = DEFAULT_EXCLUDE_PATTERNS + extra_excludes
    allowlist_patterns = DEFAULT_ALLOWLIST_PATTERNS + extra_allowlist

    results: dict = {
        "files_checked": 0,
        "errors": [],
        "warnings": [],
        "skipped": 0,
    }

    skip_dirs = _skip_dirs_from_patterns(exclude_patterns)
    resolved_ws = ws.resolve() if ws is not None else None

    for file_path in walk_files(
        check_path,
        skip_dirs=skip_dirs,
        suffixes=_CODE_EXTENSIONS,
        case_insensitive=True,
    ):
        if not file_path.is_file():
            continue

        if resolved_ws is not None and file_path.is_relative_to(resolved_ws):
            match_path = file_path.relative_to(resolved_ws)
        elif file_path.is_relative_to(check_path):
            match_path = file_path.relative_to(check_path)
        else:
            match_path = file_path

        if _matches_glob(match_path, exclude_patterns):
            results["skipped"] += 1
            continue

        if _matches_glob(match_path, allowlist_patterns):
            results["skipped"] += 1
            continue

        try:
            content = file_path.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue

        results["files_checked"] += 1
        relative_path = display_path(file_path, ws)

        for line_num, line in enumerate(content.splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith("#") or stripped.startswith("//"):
                continue

            if "re.compile(" in line:
                continue

            for pattern_name, pattern_info in PATH_PATTERNS.items():
                pattern = pattern_info["pattern"]
                if not isinstance(pattern, re.Pattern):
                    continue
                matches = pattern.findall(line)
                if not matches:
                    continue

                severity = pattern_info["severity"]
                if severity == "warning" and not include_warnings:
                    continue

                issue = {
                    "file": relative_path,
                    "line": line_num,
                    "pattern": pattern_name,
                    "description": pattern_info["description"],
                    "matches": matches,
                    "content": line.strip()[:100],
                }

                if severity == "error":
                    results["errors"].append(issue)
                else:
                    results["warnings"].append(issue)

    results["errors"].sort(key=lambda x: (x["file"], x["line"]))
    results["warnings"].sort(key=lambda x: (x["file"], x["line"]))

    error_count = len(results["errors"])
    warning_count = len(results["warnings"])

    if error_count > 0:
        files_with_errors = set(e["file"] for e in results["errors"])
        return error(
            "HARDCODED_PATHS_FOUND",
            f"Found {error_count} hardcoded paths in {len(files_with_errors)} file(s)",
            suggestion="Replace hardcoded paths with environment variables or relative paths",
        )

    if warning_count > 0:
        return success(
            data=results,
            reasoning=f"{warning_count} warning(s) found (localhost URLs). "
            f"Checked {results['files_checked']} files.",
        )

    return success(
        data=results,
        reasoning=f"No hardcoded paths found in {results['files_checked']} files",
    )
