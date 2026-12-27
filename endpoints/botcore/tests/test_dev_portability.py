"""Tests for botcore.commands.dev.portability — hardcoded path detection."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from afd.testing import assert_error, assert_success

from botcore.commands.dev.portability import _matches_glob, dev_check_paths

# ── _matches_glob ────────────────────────────────────────────────────────


def test_matches_glob_positive() -> None:
    """Matches glob pattern correctly."""
    assert _matches_glob(Path("foo/node_modules/bar.js"), ["**/node_modules/**"]) is True


def test_matches_glob_negative() -> None:
    """Non-matching path returns False."""
    assert _matches_glob(Path("src/app.py"), ["**/node_modules/**"]) is False


def test_matches_glob_multiple_patterns() -> None:
    """Matches if any pattern matches."""
    patterns = ["**/.venv/**", "**/dist/**"]
    assert _matches_glob(Path("project/dist/bundle.js"), patterns) is True
    assert _matches_glob(Path("project/src/app.js"), patterns) is False


def test_matches_glob_single_star_does_not_cross_directories() -> None:
    """Single '*' matches within one path segment, not across '/'."""
    assert _matches_glob(Path("src/test_runner/app.py"), ["**/test_*.py"]) is False
    assert _matches_glob(Path("src/test_runner/test_app.py"), ["**/test_*.py"]) is True
    assert _matches_glob(Path("test_app.py"), ["**/test_*.py"]) is True
    assert _matches_glob(Path("tests/helper.py"), ["**/tests/**"]) is True


def test_matches_glob_bare_pattern_matches_nested_filename() -> None:
    """Patterns without a slash match the file name at any depth."""
    assert _matches_glob(Path("src/deep/x.gen.py"), ["*.gen.py"]) is True
    assert _matches_glob(Path("x.gen.py"), ["*.gen.py"]) is True
    assert _matches_glob(Path("src/deep/x.py"), ["*.gen.py"]) is False


# ── dev_check_paths ──────────────────────────────────────────────────────


async def test_check_paths_no_issues(tmp_path) -> None:
    """Clean code passes portability check."""
    src = tmp_path / "src"
    src.mkdir()
    (src / "app.toml").write_text('config_dir = "relative/path"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert len(data["errors"]) == 0


async def test_check_paths_relative_path_resolves_against_workspace(tmp_path, monkeypatch) -> None:
    """A relative path names a directory under the workspace, whatever the cwd (#1355)."""
    src = tmp_path / "ws" / "src"
    src.mkdir(parents=True)
    # portability-ok: a fixture the portability scanner must flag
    (src / "config.toml").write_text('DATA_DIR = "/home/admin/data"\n')
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path / "ws"),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path="src")

    assert_error(result, "HARDCODED_PATHS_FOUND")


async def test_check_paths_detects_windows_drive(tmp_path) -> None:
    """Detects hardcoded Windows drive paths."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must flag
    (src / "config.toml").write_text('DATA_DIR = "C:\\\\Users\\\\admin\\\\data"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    assert_error(result, "HARDCODED_PATHS_FOUND")


async def test_check_paths_ignores_escape_sequences(tmp_path) -> None:
    """Mid-word colon-backslash pairs like `DTSTAMP:\\d` or `User:\\n` are not drive paths."""
    src = tmp_path / "src"
    src.mkdir()
    (src / "app.ts").write_text(
        "expect(ical).toMatch(/DTSTAMP:\\d{8}/);\nsections.push(`User:\\n${ctx.join('\\n')}`);\n"
    )

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert len(data["errors"]) == 0


async def test_check_paths_detects_unix_home(tmp_path) -> None:
    """Detects hardcoded Unix home paths."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must flag
    (src / "config.toml").write_text('LOG_DIR = "/home/deploy/logs"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    assert_error(result, "HARDCODED_PATHS_FOUND")


async def test_check_paths_detects_mac_users(tmp_path) -> None:
    """Detects hardcoded macOS user paths."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must flag
    (src / "config.toml").write_text('CACHE = "/Users/developer/cache"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    assert_error(result, "HARDCODED_PATHS_FOUND")


async def test_check_paths_detects_localhost_warning(tmp_path) -> None:
    """Detects hardcoded localhost URLs as warnings."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must flag
    (src / "config.toml").write_text('API_URL = "http://localhost:3000/api"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert len(data["warnings"]) >= 1


async def test_check_paths_excludes_warnings_when_disabled(tmp_path) -> None:
    """Warnings excluded when include_warnings=False."""
    src = tmp_path / "src"
    src.mkdir()
    (src / "config.toml").write_text('API = "http://127.0.0.1:8080/api"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src), include_warnings=False)

    data = assert_success(result)
    assert len(data["warnings"]) == 0


async def test_check_paths_skips_comments(tmp_path) -> None:
    """Skips paths in comments."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must skip
    (src / "app.toml").write_text('# Default: /home/user/.config\nconfig = "safe"\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert len(data["errors"]) == 0


async def test_check_paths_skips_regex_patterns(tmp_path) -> None:
    """Skips lines containing regex patterns (re.compile, r-strings)."""
    src = tmp_path / "src"
    src.mkdir()
    (src / "parser.toml").write_text("# regex: re.compile(r'/home/[a-z]+/data')\n")

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert len(data["errors"]) == 0


async def test_check_paths_skips_non_code_extensions(tmp_path) -> None:
    """Skips files with non-code extensions."""
    src = tmp_path / "src"
    src.mkdir()
    # portability-ok: a fixture the portability scanner must skip
    (src / "data.bin").write_bytes(b"/home/user/bad/path")

    with patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert data["files_checked"] == 0


async def test_check_paths_path_not_found(tmp_path) -> None:
    """Returns error for nonexistent path."""
    with patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path):
        result = await dev_check_paths(path=str(tmp_path / "nonexistent"))

    assert_error(result, "PATH_NOT_FOUND")


async def test_check_paths_respects_exclude_patterns(tmp_path) -> None:
    """Files matching exclude patterns are skipped."""
    src = tmp_path / "src"
    nm = src / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    # portability-ok: a fixture the portability scanner must skip
    (nm / "index.js").write_text('const p = "/home/admin/data";\n')

    with patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    # node_modules should be excluded
    assert data["files_checked"] == 0


async def test_check_paths_prunes_excluded_directories(tmp_path, record_scandirs) -> None:
    """dev_check_paths prunes excluded directories before entering them."""
    (tmp_path / "pyproject.toml").write_text(
        '[tool.botcore]\npath_check_exclude = ["**/vendor/**"]\n',
        encoding="utf-8",
    )
    src = tmp_path / "src"
    src.mkdir()
    (src / "clean.py").write_text("x = 1\n")
    for excluded in ("node_modules/pkg", ".venv/lib", "dist/out", "build/gen", "vendor/lib"):
        (src / excluded).mkdir(parents=True)
        # portability-ok: fixture inside excluded directories that must never be entered
        (src / excluded / "bad.js").write_text('const p = "/home/admin/data";\n')

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
        record_scandirs(src) as scanned,
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert data["files_checked"] == 1
    assert src.resolve() in scanned
    assert not any(
        {"node_modules", ".venv", "dist", "build", "vendor"} & set(p.relative_to(src).parts)
        for p in scanned
    )


async def test_check_paths_does_not_prune_backslash_exclude_patterns(tmp_path) -> None:
    """Backslash-delimited patterns do not match _matches_glob and must not prune dirs early."""
    (tmp_path / "pyproject.toml").write_text(
        '[tool.botcore]\npath_check_exclude = ["**\\\\backslash_only\\\\**"]\n',
        encoding="utf-8",
    )
    src = tmp_path / "src"
    (src / "backslash_only").mkdir(parents=True)
    (src / "backslash_only" / "kept.py").write_text("y = 2\n")

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert data["files_checked"] == 1


async def test_dev_check_paths_handles_build_parent_test_dir_and_raw_strings(
    tmp_path: Path, monkeypatch
) -> None:
    """dev_check_paths scans repos under /build/, src/test_*/, and raw/r\" lines (#6035)."""
    from botcore.commands.dev import portability

    ws = tmp_path / "build" / "myrepo"
    src = ws / "src" / "test_runner"
    src.mkdir(parents=True)
    (ws / ".git").mkdir()
    # portability-ok: fixture containing a raw Windows path that dev_check_paths must flag
    (src / "app.py").write_text('DATA = r"C:\\Users\\admin\\secret"\n', encoding="utf-8")

    monkeypatch.setattr(portability, "find_workspace", lambda _p=None: ws)
    res = await portability.dev_check_paths(path="src")
    assert_error(res, "HARDCODED_PATHS_FOUND")


async def test_check_paths_ignores_regex_escapes_in_raw_strings(tmp_path: Path) -> None:
    """Raw string regex escapes like r'\\d\\d:\\d\\d' are not flagged as Windows drives."""
    src = tmp_path / "src"
    src.mkdir()
    (src / "clock.py").write_text(
        'import re\nre.match(r"\\d\\d:\\d\\d", "12:34")\n', encoding="utf-8"
    )

    with (
        patch("botcore.commands.dev.portability.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.portability.DEFAULT_ALLOWLIST_PATTERNS", []),
    ):
        result = await dev_check_paths(path=str(src))

    data = assert_success(result)
    assert data["errors"] == []
