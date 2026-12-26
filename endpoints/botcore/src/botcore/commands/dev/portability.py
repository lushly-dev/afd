"""Portability checking — detect hardcoded paths for cross-platform compatibility."""

from __future__ import annotations

import fnmatch
import re
from pathlib import Path

from afd import CommandResult, error, success

from botcore.config import load_config
from botcore.utils.walk import walk_files
from botcore.utils.workspace import display_path, find_workspace, resolve_path

# Cross-platform path patterns
PATH_PATTERNS = {
    "windows_drive": {
        # Lookbehind keeps mid-word colons like `DTSTAMP:\d` or `User:\n` from matching —
        # a real drive letter is a single letter, not the tail of an identifier.
        "pattern": re.compile(r'(?<![A-Za-z0-9_])["\']?[A-Za-z]:\\[^"\']*["\']?'),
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


def _matches_glob(path: Path, patterns: list[str]) -> bool:
    """Check if path matches any glob pattern."""
    path_str = str(path).replace("\\", "/")
    return any(fnmatch.fnmatch(path_str, pattern) for pattern in patterns)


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

    for file_path in walk_files(
        check_path,
        skip_dirs=skip_dirs,
        suffixes=_CODE_EXTENSIONS,
        case_insensitive=True,
    ):
        if not file_path.is_file():
            continue

        if _matches_glob(file_path, exclude_patterns):
            results["skipped"] += 1
            continue

        if _matches_glob(file_path, allowlist_patterns):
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

            if "re.compile(" in line or "r'" in line or 'r"' in line:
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
