"""Session-cached git repository templates for the disk-* test suites.

Each disk fixture builds its repository once per pytest session, then copies it into
each test's ``tmp_path`` and rewrites the worktree and remote paths so every test keeps
an isolated repository without repeating git subprocesses.
"""

from __future__ import annotations

import os
import re
import shutil
from collections.abc import Callable
from pathlib import Path

import pytest


def clean_git_env() -> dict[str, str]:
    """Environment stripped of inherited GIT_* routing variables."""
    return {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}


def format_git_posix_path(text: str) -> str:
    """Format an OS path as the forward-slash path Git writes in worktree pointers and config.

    Strips Windows extended-length prefixes (``\\\\?\\`` and ``\\\\?\\UNC\\``) and
    converts backslashes to forward slashes so paths stay valid for Git for Windows.
    """
    if text.startswith("\\\\?\\UNC\\"):
        text = "\\\\" + text[8:]
    elif text.startswith("\\\\?\\"):
        text = text[4:]
    return text.replace("\\", "/")


def git_posix_path(path: Path) -> str:
    """Resolve ``path`` and format it for Git metadata files."""
    return format_git_posix_path(str(path.resolve()))


def _write_preserving_mtime(path: Path, text: str) -> None:
    """Overwrite an existing metadata file in place while preserving file and directory mtimes.

    Opens with ``"r+"`` (Windows ``OPEN_EXISTING``) rather than ``"w"`` (``CREATE_ALWAYS``) so
    rewriting a copied hidden ``.git`` file does not fail with ``PermissionError`` on Windows.
    """
    parent = path.parent
    parent_stat = parent.stat()
    file_stat = path.stat()
    with path.open("r+", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
        handle.truncate()
    os.utime(path, ns=(file_stat.st_atime_ns, file_stat.st_mtime_ns))
    os.utime(parent, ns=(parent_stat.st_atime_ns, parent_stat.st_mtime_ns))


def _resolve_gitdir_path(admin_dir: Path, raw: str) -> Path:
    candidate = Path(raw)
    if candidate.is_absolute():
        return candidate
    return Path(os.path.normpath(admin_dir / candidate))


def _format_git_config_value(value: str) -> str:
    if (
        any(ch in value for ch in ('"', "#", ";", "\\", "\t"))
        or "  " in value
        or value != value.strip()
    ):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


def _unquote_git_config_value(raw: str) -> str:
    text = raw.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        return re.sub(r'\\(["\\])', r"\1", text[1:-1])
    return text


def _rewrite_origin_url(config_path: Path, dest_origin: Path) -> str:
    text = config_path.read_text(encoding="utf-8")
    formatted = _format_git_config_value(git_posix_path(dest_origin))
    lines = text.splitlines(keepends=True)
    in_origin = False
    old_url: str | None = None
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("["):
            in_origin = stripped == '[remote "origin"]'
        elif in_origin:
            match = re.match(r"^(\s*)url\s*=(.*)$", line)
            if match is not None:
                old_url = _unquote_git_config_value(match.group(2))
                lines[idx] = f"{match.group(1)}url = {formatted}\n"
                break
    assert old_url is not None, f'expected [remote "origin"] url in {config_path}'
    _write_preserving_mtime(config_path, "".join(lines))
    return old_url


def _rewrite_fetch_head(
    fetch_head: Path,
    template_origin: Path,
    dest_origin: Path,
    old_url: str | None = None,
) -> None:
    if not fetch_head.is_file():
        return
    new_posix = git_posix_path(dest_origin)
    new_base = new_posix.removesuffix(".git")
    raw_forms = [
        *([] if not old_url else [old_url]),
        str(template_origin),
        str(template_origin.resolve()),
        format_git_posix_path(str(template_origin)),
        git_posix_path(template_origin),
    ]
    replacements: dict[str, str] = {}
    for form in raw_forms:
        if not form:
            continue
        replacements[form] = new_posix
        base = form.removesuffix(".git")
        if base:
            replacements.setdefault(base, new_base)
    if not replacements:
        return
    ordered = sorted(replacements, key=len, reverse=True)
    pattern = re.compile("|".join(re.escape(key) for key in ordered))
    old_text = fetch_head.read_text(encoding="utf-8")
    new_text = pattern.sub(lambda m: replacements[m.group(0)], old_text)
    if new_text != old_text:
        _write_preserving_mtime(fetch_head, new_text)


def clone_repo_template(template_root: Path, dest_root: Path) -> None:
    """Copy a template repository layout into ``dest_root`` and rewrite its git path pointers."""
    shutil.copytree(template_root, dest_root, dirs_exist_ok=True, symlinks=True)

    resolved_template_root = template_root.resolve()
    template_main = template_root / "main"
    dest_main = dest_root / "main"

    worktrees_dir = dest_main / ".git" / "worktrees"
    if worktrees_dir.is_dir():
        for dest_admin in worktrees_dir.iterdir():
            gitdir_file = dest_admin / "gitdir"
            if not dest_admin.is_dir() or not gitdir_file.is_file():
                continue
            template_admin = template_main / ".git" / "worktrees" / dest_admin.name
            raw_target = (template_admin / "gitdir").read_text(encoding="utf-8").strip()
            template_wt = _resolve_gitdir_path(template_admin, raw_target).parent.resolve()
            rel_wt = template_wt.relative_to(resolved_template_root)
            dest_wt = dest_root / rel_wt
            assert dest_wt.is_dir(), f"expected copied worktree directory at {dest_wt}"
            _write_preserving_mtime(gitdir_file, f"{git_posix_path(dest_wt / '.git')}\n")
            _write_preserving_mtime(dest_wt / ".git", f"gitdir: {git_posix_path(dest_admin)}\n")

    template_origin = template_root / "origin.git"
    dest_origin = dest_root / "origin.git"
    if template_origin.is_dir():
        old_url = _rewrite_origin_url(dest_main / ".git" / "config", dest_origin)
        _rewrite_fetch_head(
            dest_main / ".git" / "FETCH_HEAD",
            template_origin,
            dest_origin,
            old_url=old_url,
        )


def session_repo_template(
    request: pytest.FixtureRequest,
    tmp_path_factory: pytest.TempPathFactory,
    key: pytest.StashKey[Path],
    name: str,
    builder: Callable[[Path], None],
) -> Path:
    """Return the session's cached template directory for ``key``, building it once on first use."""
    template = request.session.stash.get(key, None)
    if template is None:
        template = tmp_path_factory.mktemp(name)
        builder(template)
        # Drop git's inactive default hook samples so copytree skips ~14-28 unused files per test.
        for sample in template.glob("**/hooks/*.sample"):
            sample.unlink(missing_ok=True)
        request.session.stash[key] = template
    return template
