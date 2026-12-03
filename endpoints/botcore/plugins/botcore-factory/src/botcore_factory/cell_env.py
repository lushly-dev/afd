"""Cell environment and read-only GitHub token wiring for factory cells.

A factory cell starts with a read-only fine-grained GitHub token in ``GH_TOKEN`` and
``GITHUB_TOKEN``, never falling back to the owner's ``gh`` sign-in for writes. Combined with the
Claude Code (``.claude/settings.json``) and Codex (``.codex/hooks.json``) cell hooks, ``gh``
reads work against the read-only token while every GitHub write and ``git push`` is refused and
directed to the factory gateway.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import shutil
import stat
from collections.abc import Mapping, MutableMapping
from pathlib import Path

from botcore_factory.private_files import read_private_key_with_mtime
from botcore_factory.real_run import run_process
from botcore_factory.world import WorldError

#: Marks a shell/agent process as running inside a factory cell.
CELL_FLAG_ENV = "FACTORY_CELL"
#: Names the branch a factory cell owns.
CELL_BRANCH_ENV = "FACTORY_CELL_BRANCH"
#: Optional inline read-only GitHub token supplied by a launcher.
READ_ONLY_TOKEN_ENV = "FACTORY_CELL_READ_ONLY_TOKEN"
#: Path to the private file holding the cells' read-only GitHub token.
READ_ONLY_TOKEN_FILE_ENV = "FACTORY_CELL_READ_ONLY_TOKEN_FILE"
#: Path to the private file holding the gateway's ``cell`` route token.
CELL_GATEWAY_TOKEN_FILE_ENV = "FACTORY_GATEWAY_CELL_TOKEN_FILE"
#: Relative path of the gitignored cell marker file inside a cell worktree.
CELL_MARKER_RELPATH = Path(".factory") / "cell.json"
#: Inherited GitHub credential keys cleared before a cell gets its read-only token.
_CLEARED_GITHUB_ENV = (
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_HOST",
)
#: A cell's git configuration, laid over the account's: no credential helper but one that gives
#: github.com the read-only token, and no SSH key. ``scripts/factory-cell-hook.mjs`` gives a
#: cell's Bash the same.
_CELL_GIT_CONFIG = (
    ("credential.helper", ""),
    (
        "credential.https://github.com.helper",
        '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
    ),
    ("http.https://github.com/.extraheader", ""),
    ("url.https://github.com/.insteadOf", "git@github.com:"),
    ("url.https://github.com/.insteadOf", "ssh://git@github.com/"),
)
#: Inherited gateway credential keys cleared before injecting cell credentials.
_CLEARED_GATEWAY_ENV = (
    "FACTORY_GATEWAY_TOKEN",
    "FACTORY_GATEWAY_TOKEN_FILE",
    "FACTORY_GATEWAY_ROUTE",
    "FACTORY_GATEWAY_HEARTBEAT_TOKEN",
    "FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE",
    "FACTORY_GATEWAY_HEARTBEAT_HOST",
)


def default_read_only_token_path(env: Mapping[str, str] | None = None) -> Path:
    """Default cell read-only token path: ``~/.config/factory-gateway/read-only.token``."""
    source: Mapping[str, str] = os.environ if env is None else env
    override = source.get(READ_ONLY_TOKEN_FILE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    home = source.get("HOME") or source.get("USERPROFILE")
    base = Path(home) if home else Path.home()
    return base / ".config" / "factory-gateway" / "read-only.token"


def default_cell_gateway_token_path(env: Mapping[str, str] | None = None) -> Path:
    """The cell route's token file: ``FACTORY_GATEWAY_CELL_TOKEN_FILE``, else
    ``~/.config/factory-gateway/cell.token``."""
    source: Mapping[str, str] = os.environ if env is None else env
    override = source.get(CELL_GATEWAY_TOKEN_FILE_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    home = source.get("HOME") or source.get("USERPROFILE")
    base = Path(home) if home else Path.home()
    return base / ".config" / "factory-gateway" / "cell.token"


def _cell_gateway_token_file(env: Mapping[str, str]) -> str:
    """The cell token path as text, unexpanded when ``~`` or the home directory cannot be
    resolved, so the gateway client reports it as unreadable instead of the CLI crashing."""
    try:
        return str(default_cell_gateway_token_path(env))
    except (RuntimeError, OSError):
        override = env.get(CELL_GATEWAY_TOKEN_FILE_ENV, "").strip()
        return override or "~/.config/factory-gateway/cell.token"


def is_cell_process(env: Mapping[str, str] | None = None) -> bool:
    """Whether the environment itself says this process is a cell's."""
    env = os.environ if env is None else env
    return env.get(CELL_FLAG_ENV) == "1" or bool((env.get(CELL_BRANCH_ENV) or "").strip())


def bind_cell_gateway_env(
    env: MutableMapping[str, str] | None = None,
    *,
    session_call: bool = False,
    cell: bool = False,
) -> None:
    """Put a ``factory-cell`` process on the gateway's ``cell`` route with the cell token.

    A cell started by T3 Code inherits the service's environment, which carries the foreman's
    route on the lane host and ``session`` on an agent runner; a cell never runs on either
    (#3921). ``factory-cell`` also carries interactive sessions' hand-offs, so an inherited
    ``session`` or ``owner`` route is kept for a call that passes ``"session": true``
    (``session_call``), and for any call on a machine with no cell token file at all. Neither
    exception applies to a cell (``cell``, which the CLI sets for a worktree with a cell marker,
    or ``FACTORY_CELL`` or ``FACTORY_CELL_BRANCH``), nor when ``FACTORY_GATEWAY_CELL_TOKEN_FILE``
    is set or a cell token file exists but cannot be used: those bind ``cell`` and let the
    gateway client refuse.
    An environment already on ``cell`` with a usable credential (as ``build_cell_env`` leaves
    it) is kept unless ``FACTORY_GATEWAY_CELL_TOKEN_FILE`` names another file. Otherwise the
    inherited token variables are cleared and ``FACTORY_GATEWAY_TOKEN_FILE`` points at the cell
    token, even one that is missing, so the gateway client refuses with its suggestion instead
    of sending a foreman's, lane's or session's token.
    """
    from botcore.host_client import load_token

    target: MutableMapping[str, str] = os.environ if env is None else env
    explicit = target.get(CELL_GATEWAY_TOKEN_FILE_ENV, "").strip()
    route = (target.get("FACTORY_GATEWAY_ROUTE") or "").strip().strip("/")
    cell_file = _cell_gateway_token_file(target)
    if route in ("session", "owner") and not explicit and not cell and not is_cell_process(target):
        if session_call:
            return
        path = Path(cell_file)
        if not path.exists() and not path.is_symlink():
            return
    if route == "cell" and not explicit:
        token, _, _, _ = load_token(
            token=target.get("FACTORY_GATEWAY_TOKEN"),
            token_file=target.get("FACTORY_GATEWAY_TOKEN_FILE"),
        )
        if token is not None:
            return
    target["FACTORY_GATEWAY_ROUTE"] = "cell"
    target.pop("FACTORY_GATEWAY_TOKEN", None)
    target["FACTORY_GATEWAY_TOKEN_FILE"] = cell_file


def _validate_token_text(raw: str, label: str) -> str:
    token = raw.rstrip("\r\n")
    if not token.strip():
        raise ValueError(f"{label} is empty")
    if any(ch in token for ch in ("\n", "\r", "\0")):
        raise ValueError(f"{label} must contain a single-line token without control characters")
    return token.strip()


def load_cell_read_only_token(
    token_file: Path | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> tuple[str, Path | None, float | None]:
    """Load and validate the cell's read-only GitHub token without ever echoing its value.

    Prefers an explicit ``token_file``, then ``FACTORY_CELL_READ_ONLY_TOKEN``, then
    ``FACTORY_CELL_READ_ONLY_TOKEN_FILE`` (defaulting to
    ``~/.config/factory-gateway/read-only.token``). File reads verify owner-only permissions
    (no symlinks) from one open file descriptor.
    """
    source: Mapping[str, str] = os.environ if env is None else env
    if token_file is None:
        inline = source.get(READ_ONLY_TOKEN_ENV)
        if inline is not None and inline.strip():
            return _validate_token_text(inline, READ_ONLY_TOKEN_ENV), None, None
        path = default_read_only_token_path(source)
    else:
        path = Path(token_file).expanduser()

    try:
        raw, mtime = read_private_key_with_mtime(path, owner_label="the cell user")
    except FileNotFoundError:
        raise FileNotFoundError(
            f"Cell read-only token file not found at {path}; configure "
            f"{READ_ONLY_TOKEN_FILE_ENV} (mode 0600) so cells never fall back to the owner's "
            "gh sign-in"
        ) from None
    token = _validate_token_text(raw, str(path))
    return token, path, mtime


def _header_resets(env: Mapping[str, str], cwd: Path | None) -> list[tuple[str, str]]:
    """The checkout's and account's own authorization headers, each reset by its own key: git
    sends them whatever the credential helper says, and a more specific URL wins."""
    if shutil.which("git", path=env.get("PATH")) is None:
        return []
    pattern = r"^http\.(.*\.)?extraheader$"
    try:
        found = run_process(
            ["git", "config", "--name-only", "--get-regexp", pattern],
            cwd=None if cwd is None else str(cwd),
            env=env,
        )
    except WorldError as exc:
        raise ValueError(str(exc)) from exc
    if found.returncode not in (0, 1):  # 1 is "none set".
        raise ValueError("git could not read its configuration")
    return [(key, "") for key in dict.fromkeys(found.stdout.splitlines()) if key]


def _refuse_netrc(env: Mapping[str, str]) -> None:
    """git asks the account's netrc file before any helper, and no setting turns that off."""
    home = env.get("HOME") or env.get("USERPROFILE")
    for name in (".netrc", "_netrc"):
        path = (Path(home) if home else Path.home()) / name
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if re.search(r"(?:^|\s)(?:machine\s+github\.com|default)(?:\s|$)", text, re.IGNORECASE):
            raise ValueError(f"{path} signs git in to github.com, and a cell's git would use it")


def _apply_read_only_github(
    env: MutableMapping[str, str], token: str, cwd: Path | None = None
) -> None:
    """Make ``token`` the only GitHub credential ``gh`` and ``git`` find. ``gh`` prefers
    ``GH_TOKEN`` to a stored sign-in; git is given its own configuration over the account's."""
    _refuse_netrc(env)
    config = [*_CELL_GIT_CONFIG, *_header_resets(env, cwd)]
    for key in _CLEARED_GITHUB_ENV:
        env.pop(key, None)
    env["GH_TOKEN"] = token
    env["GITHUB_TOKEN"] = token
    for index, (key, value) in enumerate(config):
        env[f"GIT_CONFIG_KEY_{index}"] = key
        env[f"GIT_CONFIG_VALUE_{index}"] = value
    env["GIT_CONFIG_COUNT"] = str(len(config))
    env["GIT_SSH_COMMAND"] = "false"
    env["GIT_ASKPASS"] = ""  # Set but empty, so git does not go on to SSH_ASKPASS.
    env["GIT_TERMINAL_PROMPT"] = "0"


def bind_cell_github_env(
    env: MutableMapping[str, str] | None = None, cwd: Path | None = None
) -> None:
    """Put this process, and every ``gh`` and ``git`` it starts, on the read-only token (#4007).

    ``factory-cell``'s own ``gh`` calls never pass through the cell hooks, so whatever credential
    the T3 Code service passed down would serve them. Raises ``OSError`` or ``ValueError``, with
    the environment unchanged, when there is no usable read-only token or git would use another
    credential: the caller refuses. ``cwd`` is the checkout whose git configuration applies.
    """
    target: MutableMapping[str, str] = os.environ if env is None else env
    token, _, _ = load_cell_read_only_token(env=target)
    _apply_read_only_github(target, token, cwd)


def build_cell_env(
    branch: str,
    *,
    base_env: Mapping[str, str] | None = None,
    token_file: Path | None = None,
    gateway_token_file: Path | None = None,
) -> dict[str, str]:
    """Build a cell's environment carrying the read-only GitHub token and cell identity.

    Clears inherited GitHub enterprise credentials and any parent gateway route/bearer so a cell
    never inherits a foreman, lane, or owner token. When ``gateway_token_file`` is given, validates
    its permissions and binds ``FACTORY_GATEWAY_ROUTE=cell`` and ``FACTORY_GATEWAY_TOKEN_FILE``.
    Refuses when no valid private read-only token is available rather than falling back to the
    owner's ``gh`` sign-in.
    """
    if not branch or not branch.strip():
        raise ValueError("branch must be a non-empty git branch name")
    source: Mapping[str, str] = os.environ if base_env is None else base_env
    token, resolved_path, _ = load_cell_read_only_token(token_file, env=source)

    gw_path: Path | None = None
    if gateway_token_file is not None:
        gw_path = Path(gateway_token_file).expanduser()
        raw_gw, _ = read_private_key_with_mtime(gw_path, owner_label="the cell user")
        _validate_token_text(raw_gw, str(gw_path))

    result = dict(source)
    for key in _CLEARED_GATEWAY_ENV:
        result.pop(key, None)
    _apply_read_only_github(result, token)
    if resolved_path is not None:
        # Avoid leaving an inherited inline token beside an explicit token_file.
        result.pop(READ_ONLY_TOKEN_ENV, None)
    result[CELL_FLAG_ENV] = "1"
    result[CELL_BRANCH_ENV] = branch.strip()
    if resolved_path is not None:
        result[READ_ONLY_TOKEN_FILE_ENV] = str(resolved_path)
    if gw_path is not None:
        result["FACTORY_GATEWAY_ROUTE"] = "cell"
        result["FACTORY_GATEWAY_TOKEN_FILE"] = str(gw_path)
    return result


def write_cell_marker(worktree: Path, branch: str) -> Path:
    """Write ``<worktree>/.factory/cell.json`` so cell hooks identify this worktree as a cell.

    Refuses symlinks on ``.factory`` and ``.factory/cell.json`` (using ``O_NOFOLLOW`` on POSIX
    and a link check + ``fstat`` regular-file check) so attaching a cell worktree can never
    overwrite a file outside the worktree. Never writes any token or secret to disk.
    """
    if not branch or not branch.strip():
        raise ValueError("branch must be a non-empty git branch name")
    root = Path(worktree)
    marker_dir = root / CELL_MARKER_RELPATH.parent
    if marker_dir.is_symlink():
        raise ValueError(f"{marker_dir} must be a directory, not a symlink")
    marker_dir.mkdir(exist_ok=True)
    if marker_dir.is_symlink() or not marker_dir.is_dir():
        raise ValueError(f"{marker_dir} must be a regular directory")

    marker = marker_dir / CELL_MARKER_RELPATH.name
    if marker.is_symlink():
        raise ValueError(f"{marker} must be a regular file, not a symlink")
    payload = (
        json.dumps({"branch": branch.strip(), "readOnlyToken": True}, indent=2) + "\n"
    ).encode("utf-8")
    # Write to a brand-new exclusive temp file inside `.factory` and atomically replace
    # `cell.json`, so neither a symlink nor a pre-existing hard link can overwrite another inode.
    tmp_path = marker_dir / f".cell.json.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
    )
    fd = -1
    try:
        fd = os.open(tmp_path, flags, 0o600)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"{tmp_path} is not a regular file")
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(payload)
            handle.flush()
        if marker_dir.is_symlink() or marker.is_symlink():
            raise ValueError(f"{marker} must be a regular file, not a symlink")
        os.replace(tmp_path, marker)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise
    return marker
