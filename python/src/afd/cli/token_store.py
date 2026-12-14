"""Separate owner-only OAuth token store (``spec/authorization.md``, M9.4).

Mirrors ``packages/cli/src/token-store.ts``. Tokens are persisted in ``tokens.json``
beside the CLI state directory — never inside ``state.json``. Entries are keyed by
canonical resource URI so a token obtained for one server is never sent to another.

Security hardening:
- POSIX: enforces a private (``0o700``) owner-owned directory on reads and writes,
  opens existing files with ``O_NOFOLLOW`` where available, and checks ownership,
  regular-file type, and mode (``mode & 0o077 == 0``) on the opened descriptor.
- Windows: applies a restricted DACL (current user SID, SYSTEM, Administrators) to an
  empty temporary file *before* writing token bytes, and verifies the effective SDDL
  DACL before reading ``tokens.json`` or ``--client-secret-file``.
- Concurrency: serializes store mutations and cross-process token refreshes with an
  exclusive lockfile beside ``tokens.json``, and supports conditional delete on matching
  refresh token.
"""

from __future__ import annotations

import asyncio
import contextlib
import errno
import json
import math
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeVar

from afd.cli.oauth_protocol import (
    TokenAuthMethod,
    canonical_resource_uri,
    is_valid_bearer_token,
    same_resource,
)

TOKEN_STORE_VERSION = 1
TOKEN_FILE_MODE = 0o600
TOKEN_DIR_MODE = 0o700

_SYSTEM_SID = "S-1-5-18"
_ADMINISTRATORS_SID = "S-1-5-32-544"
_LOCK_STALE_SECONDS = 30.0
_LOCK_TIMEOUT_SECONDS = 5.0
_LOCK_RETRY_SECONDS = 0.025

_cached_windows_user_sid: str | None = None
_T = TypeVar("_T")


class TokenStoreError(Exception):
    """Raised when the token store or a secret file fails a permission or integrity check."""

    def __init__(self, message: str, suggestion: str) -> None:
        super().__init__(message)
        self.message = message
        self.suggestion = suggestion


@dataclass(frozen=True)
class StoredOAuthToken:
    """Persisted OAuth token entry for a single canonical resource URI."""

    resource: str
    issuer: str
    token_endpoint: str
    client_id: str
    client_auth_method: TokenAuthMethod
    access_token: str
    updated_at: str
    refresh_token: str | None = None
    expires_at: int | None = None
    scope: str | None = None

    def __repr__(self) -> str:
        return (
            f"StoredOAuthToken(resource={self.resource!r}, issuer={self.issuer!r}, "
            f"client_id={self.client_id!r}, client_auth_method={self.client_auth_method!r}, "
            f"access_token='[redacted]', "
            f"refresh_token={'[redacted]' if self.refresh_token is not None else None!r}, "
            f"expires_at={self.expires_at!r}, scope={self.scope!r}, updated_at={self.updated_at!r})"
        )

    def to_wire(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "resource": self.resource,
            "issuer": self.issuer,
            "tokenEndpoint": self.token_endpoint,
            "clientId": self.client_id,
            "clientAuthMethod": self.client_auth_method,
            "accessToken": self.access_token,
            "updatedAt": self.updated_at,
        }
        if self.refresh_token is not None:
            out["refreshToken"] = self.refresh_token
        if self.expires_at is not None:
            out["expiresAt"] = self.expires_at
        if self.scope is not None:
            out["scope"] = self.scope
        return out

    def to_summary(self) -> StoredOAuthTokenSummary:
        return StoredOAuthTokenSummary(
            resource=self.resource,
            issuer=self.issuer,
            client_id=self.client_id,
            client_auth_method=self.client_auth_method,
            has_refresh_token=bool(self.refresh_token),
            updated_at=self.updated_at,
            scope=self.scope,
            expires_at=self.expires_at,
        )


@dataclass(frozen=True)
class StoredOAuthTokenSummary:
    """Public summary of a stored OAuth token: never contains raw access or refresh tokens."""

    resource: str
    issuer: str
    client_id: str
    client_auth_method: TokenAuthMethod
    has_refresh_token: bool
    updated_at: str
    scope: str | None = None
    expires_at: int | None = None

    def to_wire(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "resource": self.resource,
            "issuer": self.issuer,
            "clientId": self.client_id,
            "clientAuthMethod": self.client_auth_method,
            "hasRefreshToken": self.has_refresh_token,
            "updatedAt": self.updated_at,
        }
        if self.scope is not None:
            out["scope"] = self.scope
        if self.expires_at is not None:
            out["expiresAt"] = self.expires_at
        return out


@dataclass
class TokenStoreFile:
    """Versioned on-disk token store envelope."""

    version: int
    entries: dict[str, StoredOAuthToken]


def get_token_store_path(state_file: Path | str | None = None) -> Path:
    """Return path to the CLI's separate OAuth token store (``tokens.json`` beside ``state.json``)."""
    if state_file is not None:
        return Path(state_file).parent / "tokens.json"
    main_mod = sys.modules.get("afd.cli.main")
    if main_mod is not None:
        configured = getattr(main_mod, "STATE_FILE", None)
        if configured is not None:
            return Path(configured).parent / "tokens.json"
    return Path.home() / ".afd" / "tokens.json"


def restrict_state_file(state_file: Path | str) -> None:
    """Restrict a CLI state directory/file written by an older CLI to owner-only permissions."""
    path = Path(state_file)
    if sys.platform == "win32":  # pragma: no cover - Windows only
        if path.parent.exists():
            restrict_windows_acl(path.parent)
            assert_windows_private_acl(path.parent, "AFD state directory")
        if path.exists():
            restrict_windows_acl(path)
            assert_windows_private_acl(path, "AFD state file")
        return
    try:
        dir_stats = os.lstat(path.parent)
        if (
            not stat.S_ISLNK(dir_stats.st_mode)
            and stat.S_ISDIR(dir_stats.st_mode)
            and dir_stats.st_uid == os.getuid()
            and (dir_stats.st_mode & 0o077) != 0
        ):
            os.chmod(path.parent, TOKEN_DIR_MODE)
    except OSError:
        pass
    try:
        file_stats = os.lstat(path)
        if (
            not stat.S_ISLNK(file_stats.st_mode)
            and stat.S_ISREG(file_stats.st_mode)
            and file_stats.st_uid == os.getuid()
            and (file_stats.st_mode & 0o077) != 0
        ):
            os.chmod(path, TOKEN_FILE_MODE)
    except OSError:
        pass


def _system32_tool(exe: str) -> str:
    root = os.environ.get("SYSTEMROOT")
    return str(Path(root) / "System32" / exe) if root else exe


def _windows_subprocess_flags() -> int:
    return int(getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _current_windows_user_sid() -> str:
    global _cached_windows_user_sid
    if _cached_windows_user_sid:
        return _cached_windows_user_sid
    try:
        proc = subprocess.run(
            [_system32_tool("whoami.exe"), "/user", "/fo", "csv", "/nh"],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
            creationflags=_windows_subprocess_flags(),
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise TokenStoreError(
            "Could not determine the current Windows account SID to restrict token file permissions.",
            "Check that whoami.exe runs in this environment.",
        ) from exc
    match = re.search(r'"(S-1-[0-9-]+)"', proc.stdout.strip())
    if not match:
        raise TokenStoreError(
            "Could not determine the current Windows account SID to restrict token file permissions.",
            "Check that whoami.exe runs in this environment.",
        )
    _cached_windows_user_sid = match.group(1)
    return _cached_windows_user_sid


def restrict_windows_acl(path: Path | str) -> None:
    """Replace a Windows file/directory's DACL with a protected owner-only DACL.

    Uses ``SetNamedSecurityInfoW`` with ``DACL_SECURITY_INFORMATION |
    PROTECTED_DACL_SECURITY_INFORMATION`` so both inherited ACEs and any pre-existing explicit
    grants to other accounts are removed atomically.
    """
    if sys.platform != "win32":  # pragma: no cover - Windows only
        return
    import ctypes
    from ctypes import wintypes

    target = Path(path)
    sid = _current_windows_user_sid()
    path_str = str(target)
    remediation = (
        f'Run icacls "{path_str}" /reset && icacls "{path_str}" /inheritance:r /grant:r '
        f'"*{sid}:(F)" "*{_SYSTEM_SID}:(F)" "*{_ADMINISTRATORS_SID}:(F)".'
    )
    ace_flags = "OICI" if target.is_dir() else ""
    sddl = f"D:P(A;{ace_flags};FA;;;{sid})(A;{ace_flags};FA;;;SY)(A;{ace_flags};FA;;;BA)"
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    convert_sddl = advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW
    convert_sddl.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.c_void_p,
    ]
    convert_sddl.restype = wintypes.BOOL

    get_dacl = advapi32.GetSecurityDescriptorDacl
    get_dacl.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(wintypes.BOOL),
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(wintypes.BOOL),
    ]
    get_dacl.restype = wintypes.BOOL

    set_named_security = advapi32.SetNamedSecurityInfoW
    set_named_security.argtypes = [
        wintypes.LPWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
    ]
    set_named_security.restype = wintypes.DWORD

    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p

    sd = ctypes.c_void_p()
    if not convert_sddl(sddl, 1, ctypes.byref(sd), None):
        raise TokenStoreError(
            f"Could not construct Windows security descriptor for {path_str}.",
            remediation,
        )
    try:
        dacl_present = wintypes.BOOL()
        dacl = ctypes.c_void_p()
        dacl_defaulted = wintypes.BOOL()
        if not get_dacl(
            sd, ctypes.byref(dacl_present), ctypes.byref(dacl), ctypes.byref(dacl_defaulted)
        ):
            raise TokenStoreError(
                f"Could not extract Windows DACL for {path_str}.",
                remediation,
            )
        # SE_FILE_OBJECT=1, DACL_SECURITY_INFORMATION (4) | PROTECTED_DACL_SECURITY_INFORMATION (0x80000000)
        status = set_named_security(
            path_str,
            1,
            0x80000004,
            None,
            None,
            dacl,
            None,
        )
        if status != 0:
            raise TokenStoreError(
                f"Could not replace Windows DACL on {path_str} (error {status}).",
                remediation,
            )
    finally:
        local_free(sd)


def _parse_and_validate_windows_sddl(sddl: str, path_str: str, label: str, sid: str) -> None:
    """Validate that a Windows SDDL string grants allow ACEs only to owner/SYSTEM/Administrators."""
    remediation = (
        f'Run: icacls "{path_str}" /inheritance:r /grant:r '
        f'"*{sid}:(F)" "*{_SYSTEM_SID}:(F)" "*{_ADMINISTRATORS_SID}:(F)".'
    )
    allowed_trustees = {"SY", "BA", "OW", _SYSTEM_SID, _ADMINISTRATORS_SID, sid}
    # Windows SDDL abbreviates the built-in Local Administrator account (RID -500) as `LA`.
    if sid.endswith("-500"):
        allowed_trustees.add("LA")
    dacl_idx = sddl.find("D:")
    if dacl_idx < 0:
        raise TokenStoreError(f"{label} at {path_str} has no Windows DACL.", remediation)
    sacl_idx = sddl.find("S:", dacl_idx + 2)
    dacl_body = sddl[dacl_idx:sacl_idx] if sacl_idx >= 0 else sddl[dacl_idx:]

    saw_allow_ace = False
    for match in re.finditer(r"\(([^)]+)\)", dacl_body):
        parts = match.group(1).split(";")
        if len(parts) < 6:
            continue
        ace_type = parts[0]
        trustee = parts[5]
        if ace_type in ("A", "OA", "XA", "ZA"):
            saw_allow_ace = True
            if trustee not in allowed_trustees:
                raise TokenStoreError(
                    f"{label} at {path_str} has overly broad Windows permissions "
                    f"(accessible to {trustee}).",
                    remediation,
                )
    if not saw_allow_ace:
        raise TokenStoreError(
            f"{label} at {path_str} has an empty or unreadable Windows DACL.",
            remediation,
        )


def open_private_exclusive_file(path: Path | str) -> int:
    """Create a new regular file exclusively with owner-only permissions before writing bytes.

    On POSIX, opens with ``O_CREAT | O_EXCL`` and ``0o600`` plus ``fchmod``.
    On Windows, creates the file via ``CreateFileW`` with a protected owner-only
    ``SECURITY_ATTRIBUTES`` descriptor and ``GENERIC_WRITE | WRITE_DAC`` so the file is born
    private with no unprotected window and no ``WRITE_DAC`` access failure.
    """
    target = Path(path)
    if sys.platform != "win32":
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, TOKEN_FILE_MODE)
        if hasattr(os, "fchmod"):
            os.fchmod(fd, TOKEN_FILE_MODE)
        else:  # pragma: no cover - non-fchmod POSIX
            os.chmod(target, TOKEN_FILE_MODE)
        return fd

    # pragma: no cover - Windows only
    import ctypes
    import msvcrt
    from ctypes import wintypes

    sid = _current_windows_user_sid()
    path_str = str(target)
    remediation = (
        f'Run icacls "{path_str}" /inheritance:r /grant:r '
        f'"*{sid}:(F)" "*{_SYSTEM_SID}:(F)" "*{_ADMINISTRATORS_SID}:(F)".'
    )
    sddl = f"D:P(A;;FA;;;{sid})(A;;FA;;;SY)(A;;FA;;;BA)"
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    convert_sddl = advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW
    convert_sddl.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.c_void_p,
    ]
    convert_sddl.restype = wintypes.BOOL

    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p

    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [ctypes.c_void_p]
    close_handle.restype = wintypes.BOOL

    class _SecurityAttributes(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", ctypes.c_void_p),
            ("bInheritHandle", wintypes.BOOL),
        ]

    sd = ctypes.c_void_p()
    if not convert_sddl(sddl, 1, ctypes.byref(sd), None):
        raise TokenStoreError(
            f"Could not construct Windows security descriptor for {path_str}.",
            remediation,
        )
    try:
        sa = _SecurityAttributes()
        sa.nLength = ctypes.sizeof(_SecurityAttributes)
        sa.lpSecurityDescriptor = sd
        sa.bInheritHandle = False

        create_file = kernel32.CreateFileW
        create_file.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(_SecurityAttributes),
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        create_file.restype = ctypes.c_void_p

        # GENERIC_WRITE (0x40000000) | WRITE_DAC (0x00040000), CREATE_NEW (1), FILE_ATTRIBUTE_NORMAL (0x80)
        handle = create_file(
            path_str,
            0x40040000,
            0,
            ctypes.byref(sa),
            1,
            0x80,
            None,
        )
        invalid_handle = ctypes.c_void_p(-1).value
        if not handle or handle == invalid_handle:
            win_err = ctypes.get_last_error()
            raise TokenStoreError(
                f"Could not create private Windows file {path_str} (error {win_err}).",
                remediation,
            )
        try:
            open_flags = os.O_WRONLY | getattr(os, "O_BINARY", 0)
            return msvcrt.open_osfhandle(handle, open_flags)
        except OSError:
            close_handle(ctypes.c_void_p(handle))
            raise
    finally:
        local_free(sd)


def _assert_windows_private_acl_handle(fd: int, path: Path | str, label: str) -> None:
    """Verify owner-only DACL directly on an open Windows file descriptor (no pathname TOCTOU)."""
    if sys.platform != "win32":  # pragma: no cover - Windows only
        return
    import ctypes
    import msvcrt
    from ctypes import wintypes

    sid = _current_windows_user_sid()
    path_str = str(path)
    remediation = (
        f'Run: icacls "{path_str}" /inheritance:r /grant:r '
        f'"*{sid}:(F)" "*{_SYSTEM_SID}:(F)" "*{_ADMINISTRATORS_SID}:(F)".'
    )
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    get_security_info = advapi32.GetSecurityInfo
    get_security_info.argtypes = [
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_void_p),
    ]
    get_security_info.restype = wintypes.DWORD

    convert_to_sddl = advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW
    convert_to_sddl.argtypes = [
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.c_void_p,
    ]
    convert_to_sddl.restype = wintypes.BOOL

    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p

    handle = msvcrt.get_osfhandle(fd)
    sd = ctypes.c_void_p()
    # SE_FILE_OBJECT=1, DACL_SECURITY_INFORMATION=4
    status = get_security_info(
        ctypes.c_void_p(handle),
        1,
        4,
        None,
        None,
        None,
        None,
        ctypes.byref(sd),
    )
    if status != 0:
        raise TokenStoreError(
            f"{label} at {path_str} could not be inspected for Windows ACL permissions.",
            remediation,
        )
    sddl_ptr = ctypes.c_void_p()
    try:
        if not convert_to_sddl(sd, 1, 4, ctypes.byref(sddl_ptr), None):
            raise TokenStoreError(
                f"{label} at {path_str} could not be converted to SDDL.",
                remediation,
            )
        sddl = ctypes.wstring_at(sddl_ptr.value) if sddl_ptr.value else ""
    finally:
        if sddl_ptr.value:
            local_free(sddl_ptr)
        local_free(sd)

    _parse_and_validate_windows_sddl(sddl, path_str, label, sid)


def assert_windows_private_acl(path: Path | str, label: str = "Token store") -> None:
    """Inspect a Windows file's SDDL DACL via ``icacls.exe /save`` and verify owner-only allow ACEs."""
    sid = _current_windows_user_sid()
    path_str = str(path)
    acl_dump = Path(tempfile.gettempdir()) / f".afd-acl-{secrets.token_hex(8)}.tmp"
    remediation = (
        f'Run: icacls "{path_str}" /inheritance:r /grant:r '
        f'"*{sid}:(F)" "*{_SYSTEM_SID}:(F)" "*{_ADMINISTRATORS_SID}:(F)".'
    )
    try:
        subprocess.run(
            [_system32_tool("icacls.exe"), path_str, "/save", str(acl_dump)],
            capture_output=True,
            timeout=15,
            check=True,
            creationflags=_windows_subprocess_flags(),
        )
        raw = acl_dump.read_bytes().decode("utf-16-le").lstrip("\ufeff")
        lines = [line.strip() for line in raw.splitlines() if line.strip()]
        sddl = lines[1] if len(lines) > 1 else ""
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError) as exc:
        raise TokenStoreError(
            f"{label} at {path_str} could not be inspected for Windows ACL permissions.",
            remediation,
        ) from exc
    finally:
        with contextlib.suppress(OSError):
            acl_dump.unlink()

    _parse_and_validate_windows_sddl(sddl, path_str, label, sid)


def assert_private_directory(directory: Path | str, label: str = "OAuth token store") -> None:
    """Verify that ``directory`` (if it exists) is a real directory and owner-only."""
    dir_path = Path(directory)
    try:
        st = os.lstat(dir_path)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise TokenStoreError(
            f"{label} directory {dir_path} could not be inspected.",
            f"Check permissions on {dir_path}.",
        ) from exc

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise TokenStoreError(
            f"{label} directory {dir_path} must be a real directory, not a symlink.",
            f"Fix {dir_path} and try again.",
        )

    if sys.platform == "win32":
        assert_windows_private_acl(dir_path, f"{label} directory")
    else:
        if st.st_uid != os.getuid():
            raise TokenStoreError(
                f"{label} directory {dir_path} is not owned by the current user.",
                f"Ensure {dir_path} is owned by you with mode 700.",
            )
        if (st.st_mode & 0o077) != 0:
            raise TokenStoreError(
                f"{label} directory {dir_path} has overly broad permissions "
                "(accessible to group/others).",
                f'Run "chmod 700 {dir_path}" and try again.',
            )


def assert_private_regular_file(path: Path | str, label: str = "Token store") -> None:
    """Verify that an existing file is a regular file (never a symlink) and restricted to its owner."""
    file_path = Path(path)
    try:
        st = os.lstat(file_path)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise TokenStoreError(
            f"{label} at {file_path} could not be inspected.",
            f"Check permissions on {file_path}.",
        ) from exc

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise TokenStoreError(
            f"{label} at {file_path} must be a regular file, not a symlink or directory.",
            f"Remove {file_path} and re-run the command.",
        )

    if sys.platform == "win32":
        assert_windows_private_acl(file_path, label)
    else:
        if st.st_uid != os.getuid():
            raise TokenStoreError(
                f"{label} at {file_path} is not owned by the current user.",
                f"Ensure {file_path} is owned by you with mode 600.",
            )
        if (st.st_mode & 0o077) != 0:
            raise TokenStoreError(
                f"{label} at {file_path} has overly broad permissions "
                "(readable or writable by group/others).",
                f'Run "chmod 600 {file_path}" and try again.',
            )


def _read_private_regular_file(
    file_path: Path,
    label: str,
    *,
    missing_ok: bool,
) -> str | None:
    """Open an existing credential file without following symlinks and verify permissions on the fd."""
    try:
        pre = os.lstat(file_path)
    except FileNotFoundError as exc:
        if missing_ok:
            return None
        raise TokenStoreError(
            f"{label} at {file_path} cannot be read.",
            f"Check permissions on {file_path}.",
        ) from exc
    except OSError as exc:
        raise TokenStoreError(
            f"{label} at {file_path} cannot be read.",
            f"Check permissions on {file_path}.",
        ) from exc

    if stat.S_ISLNK(pre.st_mode) or not stat.S_ISREG(pre.st_mode):
        raise TokenStoreError(
            f"{label} at {file_path} must be a regular file, not a symlink or directory.",
            f"Remove {file_path} or point to a regular owner-only file.",
        )

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(file_path, flags)
    except FileNotFoundError as exc:
        if missing_ok:
            return None
        raise TokenStoreError(
            f"{label} at {file_path} cannot be read.",
            f"Check permissions on {file_path}.",
        ) from exc
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise TokenStoreError(
                f"{label} at {file_path} must be a regular file, not a symlink.",
                f"Remove the symlink at {file_path} and re-run.",
            ) from exc
        raise TokenStoreError(
            f"{label} at {file_path} cannot be read.",
            f"Check permissions on {file_path}.",
        ) from exc

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise TokenStoreError(
                f"{label} at {file_path} must be a regular file, not a symlink or directory.",
                f"Remove {file_path} and re-run.",
            )
        if sys.platform == "win32":
            _assert_windows_private_acl_handle(fd, file_path, label)
        else:
            if st.st_uid != os.getuid():
                raise TokenStoreError(
                    f"{label} at {file_path} is not owned by the current user.",
                    f"Ensure {file_path} is owned by you with mode 600.",
                )
            if (st.st_mode & 0o077) != 0:
                raise TokenStoreError(
                    f"{label} at {file_path} has overly broad permissions "
                    "(readable or writable by group/others).",
                    f'Run "chmod 600 {file_path}" and try again.',
                )
        chunks: list[bytes] = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    except TokenStoreError:
        raise
    except (OSError, UnicodeDecodeError) as exc:
        raise TokenStoreError(
            f"{label} at {file_path} cannot be read.",
            f"Check permissions on {file_path}.",
        ) from exc
    finally:
        with contextlib.suppress(OSError):
            os.close(fd)


def _parse_stored_entry(raw: Any) -> StoredOAuthToken | None:
    if not isinstance(raw, dict):
        return None
    resource = raw.get("resource")
    issuer = raw.get("issuer")
    token_endpoint = raw.get("tokenEndpoint")
    client_id = raw.get("clientId")
    client_auth_method = raw.get("clientAuthMethod")
    access_token = raw.get("accessToken")
    updated_at = raw.get("updatedAt")
    if (
        not isinstance(resource, str)
        or not isinstance(issuer, str)
        or not isinstance(token_endpoint, str)
        or not isinstance(client_id, str)
        or not is_valid_bearer_token(access_token)
        or not isinstance(updated_at, str)
    ):
        return None
    if client_auth_method not in ("none", "client_secret_basic", "client_secret_post"):
        return None

    refresh_token = raw.get("refreshToken")
    if refresh_token is not None and (
        not isinstance(refresh_token, str) or len(refresh_token) == 0
    ):
        return None

    expires_at = raw.get("expiresAt")
    if expires_at is not None:
        if (
            isinstance(expires_at, bool)
            or not isinstance(expires_at, (int, float))
            or not math.isfinite(expires_at)
        ):
            return None
        expires_at = int(expires_at)

    scope = raw.get("scope")
    if scope is not None and not isinstance(scope, str):
        return None

    return StoredOAuthToken(
        resource=resource,
        issuer=issuer,
        token_endpoint=token_endpoint,
        client_id=client_id,
        client_auth_method=client_auth_method,
        access_token=access_token,
        updated_at=updated_at,
        refresh_token=refresh_token,
        expires_at=expires_at,
        scope=scope,
    )


def _lock_path_for(store_path: Path) -> Path:
    return Path(f"{store_path}.lock")


def _try_acquire_os_lock(lock_path: Path) -> int | None:
    """Open ``lock_path`` and acquire a non-blocking, process-owned OS file lock.

    The kernel automatically releases the lock on process exit, preventing stale-lock
    stealing while a refresh request is still alive.
    """
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(lock_path, flags, TOKEN_FILE_MODE)
    except OSError as exc:
        raise TokenStoreError(
            f"Could not open lock file for OAuth token store at {lock_path}.",
            f"Check directory permissions for {lock_path.parent}.",
        ) from exc

    try:
        if sys.platform == "win32":  # pragma: no cover - Windows only
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            except OSError:
                os.close(fd)
                return None
        else:
            import fcntl

            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                return None
    except Exception:
        with contextlib.suppress(OSError):
            os.close(fd)
        raise

    return fd


def _release_os_lock(fd: int) -> None:
    """Release the process-owned OS lock and close its descriptor (never unlinking a shared lockfile)."""
    try:
        if sys.platform == "win32":  # pragma: no cover - Windows only
            import msvcrt

            with contextlib.suppress(OSError):
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        with contextlib.suppress(OSError):
            os.close(fd)


def _ensure_private_dir(store_path: Path) -> None:
    directory = store_path.parent
    created = not directory.exists()
    os.makedirs(directory, mode=TOKEN_DIR_MODE, exist_ok=True)
    if sys.platform == "win32" and created:
        restrict_windows_acl(directory)
    assert_private_directory(directory, "OAuth token store")


def with_token_store_lock(
    store_path: Path | str,
    fn: Callable[[], _T],
    *,
    timeout_s: float = _LOCK_TIMEOUT_SECONDS,
) -> _T:
    """Run ``fn`` while holding an exclusive, process-owned cross-process lock beside ``store_path``."""
    path = Path(store_path)
    _ensure_private_dir(path)
    lock_path = _lock_path_for(path)
    deadline = time.monotonic() + timeout_s
    fd = _try_acquire_os_lock(lock_path)
    while fd is None:
        if time.monotonic() >= deadline:
            raise TokenStoreError(
                f"Timed out waiting for OAuth token store lock at {lock_path}.",
                f"Retry once the other afd process finishes accessing {path}.",
            )
        time.sleep(_LOCK_RETRY_SECONDS)
        fd = _try_acquire_os_lock(lock_path)
    try:
        return fn()
    finally:
        _release_os_lock(fd)


async def with_token_store_lock_async(
    store_path: Path | str,
    fn: Callable[[], Awaitable[_T]],
    *,
    timeout_s: float = _LOCK_TIMEOUT_SECONDS,
) -> _T:
    """Run async ``fn`` while holding an exclusive, process-owned cross-process lock beside ``store_path``."""
    path = Path(store_path)
    _ensure_private_dir(path)
    lock_path = _lock_path_for(path)
    deadline = time.monotonic() + timeout_s
    fd = _try_acquire_os_lock(lock_path)
    while fd is None:
        if time.monotonic() >= deadline:
            raise TokenStoreError(
                f"Timed out waiting for OAuth token store lock at {lock_path}.",
                f"Retry once the other afd process finishes accessing {path}.",
            )
        await asyncio.sleep(_LOCK_RETRY_SECONDS)
        fd = _try_acquire_os_lock(lock_path)
    try:
        return await fn()
    finally:
        _release_os_lock(fd)


def read_token_store(store_path: Path | str | None = None) -> TokenStoreFile:
    """Read the token store, returning an empty store when ``tokens.json`` does not yet exist."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    assert_private_directory(path.parent, "OAuth token store")
    raw_text = _read_private_regular_file(path, "OAuth token store", missing_ok=True)
    if raw_text is None:
        return TokenStoreFile(version=TOKEN_STORE_VERSION, entries={})

    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise TokenStoreError(
            f"OAuth token store at {path} is not valid JSON.",
            f'Remove {path} and run "afd auth login" again.',
        ) from exc

    if (
        not isinstance(parsed, dict)
        or isinstance(parsed.get("version"), bool)
        or parsed.get("version") != TOKEN_STORE_VERSION
    ):
        raise TokenStoreError(
            f"OAuth token store at {path} has an unsupported format or version.",
            f'Remove {path} and run "afd auth login" again.',
        )

    raw_entries = parsed.get("entries")
    entries: dict[str, StoredOAuthToken] = {}
    if isinstance(raw_entries, dict):
        for key, value in raw_entries.items():
            if not isinstance(key, str) or key in ("__proto__", "constructor", "prototype"):
                continue
            entry = _parse_stored_entry(value)
            if entry is not None and same_resource(key, entry.resource):
                entries[key] = entry
    return TokenStoreFile(version=TOKEN_STORE_VERSION, entries=entries)


def write_token_store(store: TokenStoreFile, store_path: Path | str | None = None) -> None:
    """Atomically write ``store`` to ``store_path`` with owner-only permissions set before writing bytes."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    directory = path.parent
    _ensure_private_dir(path)
    assert_private_regular_file(path, "OAuth token store")

    temp_path = directory / f".tokens.{secrets.token_hex(8)}.tmp"
    fd: int | None = None
    try:
        # Create empty exclusive file born with owner-only permissions/ACL before writing bytes.
        fd = open_private_exclusive_file(temp_path)

        payload_obj = {
            "version": TOKEN_STORE_VERSION,
            "entries": {k: v.to_wire() for k, v in store.entries.items()},
        }
        payload = (json.dumps(payload_obj, indent=2) + "\n").encode("utf-8")
        view = memoryview(payload)
        written = 0
        while written < len(payload):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("Short write to token store")
            written += n
        os.fsync(fd)
        os.close(fd)
        fd = None

        os.replace(temp_path, path)
    except TokenStoreError:
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            temp_path.unlink()
        raise
    except OSError as exc:
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            temp_path.unlink()
        raise TokenStoreError(
            f"Could not write OAuth token store at {path}.",
            f"Check directory permissions for {directory}.",
        ) from exc


def get_stored_token(
    server_url: str,
    store_path: Path | str | None = None,
) -> StoredOAuthToken | None:
    """Look up the stored OAuth token for ``server_url`` (keyed by canonical resource URI)."""
    try:
        key = canonical_resource_uri(server_url)
    except ValueError:
        return None
    path = Path(store_path) if store_path is not None else get_token_store_path()
    # Pre-OAuth profiles inherited directory permissions. An explicit connect looks
    # for a token before saving (and securing) state.json. Only skip that lookup
    # when we can prove the store is absent. A dangling link is still a store entry.
    try:
        path.lstat()
    except FileNotFoundError:
        with contextlib.suppress(OSError):
            parent = path.parent.lstat()
            if (
                stat.S_ISDIR(parent.st_mode)
                and not getattr(parent, "st_reparse_tag", 0)
                and (sys.platform == "win32" or parent.st_uid == os.getuid())
                and stat.S_ISREG(path.with_name("state.json").lstat().st_mode)
            ):
                return None
    except OSError:
        pass  # Let the checked reader report the error with recovery instructions.
    store = read_token_store(path)
    return store.entries.get(key)


def save_stored_token(
    entry: StoredOAuthToken,
    store_path: Path | str | None = None,
) -> None:
    """Persist an OAuth token entry under its canonical resource URI (serialized across processes)."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    key = canonical_resource_uri(entry.resource)
    normalized = StoredOAuthToken(
        resource=key,
        issuer=entry.issuer,
        token_endpoint=entry.token_endpoint,
        client_id=entry.client_id,
        client_auth_method=entry.client_auth_method,
        access_token=entry.access_token,
        updated_at=entry.updated_at,
        refresh_token=entry.refresh_token,
        expires_at=entry.expires_at,
        scope=entry.scope,
    )

    def _save() -> None:
        store = read_token_store(path)
        store.entries[key] = normalized
        write_token_store(store, path)

    with_token_store_lock(path, _save)


def save_stored_token_unlocked(
    entry: StoredOAuthToken,
    store_path: Path | str | None = None,
) -> None:
    """Persist an OAuth token entry when the caller already holds the store lock."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    key = canonical_resource_uri(entry.resource)
    store = read_token_store(path)
    store.entries[key] = StoredOAuthToken(
        resource=key,
        issuer=entry.issuer,
        token_endpoint=entry.token_endpoint,
        client_id=entry.client_id,
        client_auth_method=entry.client_auth_method,
        access_token=entry.access_token,
        updated_at=entry.updated_at,
        refresh_token=entry.refresh_token,
        expires_at=entry.expires_at,
        scope=entry.scope,
    )
    write_token_store(store, path)


def delete_stored_token(
    server_url: str,
    store_path: Path | str | None = None,
) -> bool:
    """Remove the stored OAuth token for ``server_url``. Returns ``True`` if an entry existed."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    key = canonical_resource_uri(server_url)

    def _delete() -> bool:
        store = read_token_store(path)
        if key not in store.entries:
            return False
        del store.entries[key]
        write_token_store(store, path)
        return True

    return with_token_store_lock(path, _delete)


def delete_stored_token_if_refresh_matches_unlocked(
    server_url: str,
    expected_refresh_token: str,
    store_path: Path | str | None = None,
) -> bool:
    """Remove the stored OAuth token ONLY if its ``refresh_token`` still equals ``expected_refresh_token``."""
    path = Path(store_path) if store_path is not None else get_token_store_path()
    key = canonical_resource_uri(server_url)
    store = read_token_store(path)
    current = store.entries.get(key)
    if current is None or current.refresh_token != expected_refresh_token:
        return False
    del store.entries[key]
    write_token_store(store, path)
    return True


def clear_stored_tokens(store_path: Path | str | None = None) -> int:
    """Remove every stored OAuth token. Returns the number of removed entries."""
    path = Path(store_path) if store_path is not None else get_token_store_path()

    def _clear() -> int:
        store = read_token_store(path)
        count = len(store.entries)
        if count == 0:
            return 0
        write_token_store(TokenStoreFile(version=TOKEN_STORE_VERSION, entries={}), path)
        return count

    return with_token_store_lock(path, _clear)


def list_stored_tokens(store_path: Path | str | None = None) -> list[StoredOAuthTokenSummary]:
    """Return secret-free summaries of all stored tokens sorted by resource URI."""
    store = read_token_store(store_path)
    summaries = [entry.to_summary() for entry in store.entries.values()]
    summaries.sort(key=lambda s: s.resource)
    return summaries


def read_secret_file(file_path: Path | str) -> str:
    """Read a client secret from an owner-only regular file (``--client-secret-file``).

    Strips at most one trailing line break; never echoes the secret in any error.
    """
    path = Path(file_path)
    raw = _read_private_regular_file(path, "Client secret file", missing_ok=False)
    value = raw or ""
    if value.endswith("\r\n"):
        value = value[:-2]
    elif value.endswith("\n"):
        value = value[:-1]
    if not value:
        raise TokenStoreError(
            f"Client secret file at {path} is empty.",
            "Write the OAuth client secret to the file or use AFD_OAUTH_CLIENT_SECRET.",
        )
    return value
