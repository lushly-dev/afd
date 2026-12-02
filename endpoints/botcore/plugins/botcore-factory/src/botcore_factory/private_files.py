"""Private secret-file readers with owner-only permission and symlink checks.

Kept free of optional gateway dependencies (``httpx``, ``pyjwt``) so base installs of
``botcore-factory`` (cells, foreman, merge lane) can validate and read private token files
without installing the ``gateway`` extra.
"""

from __future__ import annotations

import errno
import os
import stat
from pathlib import Path


def read_private_key_with_mtime(
    path: Path, *, owner_label: str = "the service user"
) -> tuple[str, float]:
    """Read a private secret file and its modification time from one open descriptor so
    permissions, symlink refusal, contents and mtime describe the same file."""
    if os.name == "nt":
        return _read_private_key_windows(path, owner_label=owner_label)
    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        if exc.errno == getattr(errno, "ELOOP", None):
            raise ValueError(f"{path} must be a regular file, not a symlink") from None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"{path} is not a regular file")
        if info.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            raise ValueError(f"{path} is readable by others; chmod 600 it, owned by {owner_label}")
        if hasattr(os, "getuid") and info.st_uid != os.getuid():
            raise ValueError(f"{path} belongs to another user; chown it to {owner_label}")
        with os.fdopen(fd, encoding="utf-8") as handle:
            fd = -1  # Ownership transferred to the file object.
            return handle.read(), info.st_mtime
    finally:
        if fd >= 0:
            os.close(fd)


def read_private_key(path: Path) -> str:
    """The App's private key, refused when anyone but its owner can read the file."""
    return read_private_key_with_mtime(path)[0]


def read_private_file_mtime(path: Path, *, owner_label: str = "the service user") -> float:
    """Validate a private single-line secret file (such as the cells' read-only token) from one
    open descriptor and return only its modification time without retaining the secret."""
    raw, mtime = read_private_key_with_mtime(path, owner_label=owner_label)
    token = raw.rstrip("\r\n")
    if not token.strip():
        raise ValueError(f"{path} is empty")
    if any(ch in token for ch in ("\n", "\r", "\0")):
        raise ValueError(f"{path} must contain a single-line token without control characters")
    return mtime


def _read_private_key_windows(
    path: Path, *, owner_label: str = "the service user"
) -> tuple[str, float]:
    # Windows reports every writable file as mode 0o666, so judge the ACL instead, by
    # Botcore's token-store rule: owned by and granted only to this user, SYSTEM and
    # Administrators, and not a reparse point. An unreadable ACL is refused.
    from botcore._windows_security import open_private

    try:
        descriptor = open_private(path)
    except PermissionError as error:
        raise ValueError(
            f"{path} is not private to {owner_label} ({error}); grant only {owner_label}, "
            "SYSTEM and Administrators, and make it the owner"
        ) from None
    with os.fdopen(descriptor, encoding="utf-8") as key:
        return key.read(), os.fstat(key.fileno()).st_mtime
