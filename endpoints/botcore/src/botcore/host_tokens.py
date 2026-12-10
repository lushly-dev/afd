"""Bearer tokens for a host served over HTTP: one per caller, bound to one route.

The store is a JSON file only the operator account reads. It keeps each token's SHA-256, never
the token, with the route it opens and the actor it names. Tokens are issued, listed and
revoked from the operator's own shell (``botcore host-token``), never over a route. The file is
re-read when it changes, so a revocation takes effect on the next call without a restart.

A token may carry a ``scope`` and an ``expiresAt``: a host that issues narrower tokens of its own
(the factory gateway's writer tokens, bound to one branch) keeps them here, so the one check every
call passes reads them. A token past its ``expiresAt``, or whose scope holds a key this version
does not know, is not active: a scope is never widened by being misread.

Every change takes an exclusive OS lock on ``<store>.lock``, writes a fresh temporary file,
syncs it and renames it into place, so a reader sees the old file or the new one, never a partial
one. Windows readers share that lock to keep open files apart from replacement; native ACLs
allow only the operator account, SYSTEM and Administrators.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    from ._windows_security import ensure_directory, open_private, pinned_directory

PREFIX = "bct_"
ACTOR_KINDS = ("human", "agent", "service")
#: The one form ``expiresAt`` takes, so it orders as text against ``_now``.
_STAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
#: The keys a token's scope may hold; a scope with any other is refused, not ignored.
#: ``instance`` names the session that asked for a writer, one per worktree (#4829).
SCOPE_KEYS = frozenset({"repo", "branch", "kind", "issuer", "instance"})


def _digest(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class TokenRecord:
    id: str
    route: str
    kind: str
    actor: str
    label: str | None
    issued_at: str
    revoked_at: str | None = None
    scope: dict[str, str] | None = None
    expires_at: str | None = None
    #: False when the stored row held a scope or expiry this version cannot read.
    readable: bool = True

    @property
    def active(self) -> bool:
        if self.revoked_at is not None or not self.readable:
            return False
        return self.expires_at is None or self.expires_at > _now()

    def public(self) -> dict[str, Any]:
        """What ``list`` shows: everything but the digest, which the record never holds."""
        return {
            "id": self.id,
            "route": self.route,
            "kind": self.kind,
            "actor": self.actor,
            "label": self.label,
            "issuedAt": self.issued_at,
            "revokedAt": self.revoked_at,
            **({"scope": dict(self.scope)} if self.scope is not None else {}),
            **({"expiresAt": self.expires_at} if self.expires_at is not None else {}),
        }


def _scope(row: dict[str, Any]) -> tuple[dict[str, str] | None, str | None, bool]:
    """A stored row's scope and expiry, and whether this version can read them."""
    scope, expires = row.get("scope"), row.get("expiresAt")
    readable = True
    if scope is not None and not (
        isinstance(scope, dict)
        and set(scope) <= SCOPE_KEYS
        and all(isinstance(v, str) for v in scope.values())
    ):
        scope, readable = None, False
    if expires is not None and not (isinstance(expires, str) and _STAMP.fullmatch(expires)):
        expires, readable = None, False
    return scope, expires, readable


def _record(row: dict[str, Any]) -> TokenRecord:
    scope, expires, readable = _scope(row)
    return TokenRecord(
        id=row["id"],
        route=row["route"],
        kind=row["kind"],
        actor=row["actor"],
        label=row.get("label"),
        issued_at=row["issuedAt"],
        revoked_at=row.get("revokedAt"),
        scope=scope,
        expires_at=expires,
        readable=readable,
    )


def _new_token(
    route: str,
    kind: str,
    actor: str,
    label: str | None,
    scope: dict[str, str] | None = None,
    expires_at: str | None = None,
) -> tuple[TokenRecord, str]:
    if kind not in ACTOR_KINDS:
        raise ValueError(f"kind must be one of {', '.join(ACTOR_KINDS)}, not {kind!r}")
    if not route or not actor:
        raise ValueError("A token needs a route and an actor id")
    if scope is not None and not set(scope) <= SCOPE_KEYS:
        raise ValueError(f"A scope may hold only {', '.join(sorted(SCOPE_KEYS))}")
    secret = PREFIX + secrets.token_urlsafe(32)
    record = TokenRecord(
        id=secrets.token_hex(4),
        route=route,
        kind=kind,
        actor=actor,
        label=label,
        issued_at=_now(),
        scope=dict(scope) if scope is not None else None,
        expires_at=expires_at,
    )
    return record, secret


class TokenStore:
    """Tokens in ``path``: issue, verify, list and revoke."""

    def __init__(self, path: Path) -> None:
        self.path = Path(os.path.abspath(path)) if sys.platform == "win32" else Path(path)
        self._lock = threading.Lock()
        self._loaded: tuple[tuple[int, ...], dict[str, TokenRecord]] | None = None

    # ── file ──────────────────────────────────────────────────────────────

    def _read(self) -> dict[str, dict[str, Any]]:
        if sys.platform == "win32":
            try:
                descriptor = open_private(self.path)
            except FileNotFoundError:
                return {}
            with os.fdopen(descriptor, encoding="utf-8") as handle:
                raw: dict[str, Any] = json.load(handle)
                tokens = raw.get("tokens", {})
                return tokens if isinstance(tokens, dict) else {}
        if not self.path.exists():
            return {}
        data: dict[str, Any] = json.loads(self.path.read_text(encoding="utf-8"))
        tokens = data.get("tokens", {})
        return tokens if isinstance(tokens, dict) else {}

    def _directory(self) -> Path:
        directory = self.path.parent
        if sys.platform == "win32":
            ensure_directory(directory)
        elif not directory.exists():
            directory.mkdir(parents=True, mode=0o700)
        return directory

    @contextmanager
    def _exclusive(self) -> Iterator[None]:
        """This process's lock, and an OS lock on ``<store>.lock`` across processes."""
        with self._lock:
            if sys.platform == "win32":
                guard: Any = pinned_directory(self.path.parent)
            else:
                guard = nullcontext(self._directory())
            with guard as directory:
                lock = directory / f"{self.path.name}.lock"
                if sys.platform == "win32":
                    descriptor = open_private(lock, create=True, lock=True)
                else:
                    descriptor = os.open(
                        lock, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600
                    )
                try:
                    if sys.platform == "win32":
                        import msvcrt

                        # LK_LOCK retries once a second, which would stall an HTTP
                        # handler for a second on any contention. Poll instead, with
                        # the same ten-second limit, and fail closed past it.
                        deadline = time.monotonic() + 10
                        while True:
                            try:
                                msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
                                break
                            except OSError:
                                if time.monotonic() >= deadline:
                                    raise
                                time.sleep(0.01)
                    else:
                        import fcntl

                        fcntl.flock(descriptor, fcntl.LOCK_EX)
                    yield
                finally:
                    os.close(descriptor)  # Closing releases the OS lock.

    @contextmanager
    def _reading(self) -> Iterator[None]:
        # Windows' CRT readers can prevent replacement. The shared store lock also
        # prevents a reader from observing another process between read and write.
        with self._exclusive() if sys.platform == "win32" else self._lock:
            yield

    def _write(self, tokens: dict[str, dict[str, Any]]) -> None:
        """Replace the store atomically; call inside ``_exclusive``."""
        directory = self._directory()
        if sys.platform == "win32":
            temporary = directory / f".{self.path.name}.{secrets.token_hex(16)}"
            descriptor = open_private(temporary, create=True)
        else:
            # mkstemp creates a new file (O_EXCL), readable by the owner only.
            descriptor, temp_path = tempfile.mkstemp(prefix=f".{self.path.name}.", dir=directory)
            temporary = Path(temp_path)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump({"version": 1, "tokens": tokens}, handle, indent=2, sort_keys=True)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        self._loaded = None

    def _stamp(self) -> tuple[int, ...]:
        try:
            if sys.platform == "win32":
                descriptor = open_private(self.path)
                try:
                    info = os.fstat(descriptor)
                finally:
                    os.close(descriptor)
            else:
                info = self.path.stat()
        except FileNotFoundError:
            return ()
        return (info.st_ino, info.st_mtime_ns, info.st_size)

    def _by_digest(self) -> dict[str, TokenRecord]:
        stamp = self._stamp()
        if self._loaded is None or self._loaded[0] != stamp:
            records = {}
            for digest, row in self._read().items():
                records[digest] = _record(row)
            self._loaded = (stamp, records)
        return self._loaded[1]

    # ── operations ────────────────────────────────────────────────────────

    def issue(
        self,
        route: str,
        kind: str,
        actor: str,
        label: str | None = None,
        *,
        scope: dict[str, str] | None = None,
        expires_at: str | None = None,
    ) -> tuple[TokenRecord, str]:
        """A new token for ``route`` naming ``kind``/``actor``, with an optional ``scope`` and
        ``expires_at``; returns it once, with its record. Only its digest is stored."""
        record, secret = _new_token(route, kind, actor, label, scope, expires_at)
        with self._exclusive():
            tokens = self._read()
            tokens[_digest(secret)] = record.public()
            self._write(tokens)
        return record, secret

    def issue_first(
        self, route: str, kind: str, actor: str, label: str | None = None
    ) -> tuple[TokenRecord, str] | None:
        """Like :meth:`issue`, but only while ``route`` has no active token, checked and issued
        under one lock; None when one is active. Two callers cannot both issue the first."""
        record, secret = _new_token(route, kind, actor, label)
        with self._exclusive():
            tokens = self._read()
            if any(row["route"] == route and not row.get("revokedAt") for row in tokens.values()):
                return None
            tokens[_digest(secret)] = record.public()
            self._write(tokens)
        return record, secret

    def ensure(self) -> None:
        """Create the store, empty, if it does not exist yet."""
        with self._exclusive():
            if not self._stamp():
                self._write({})

    def verify(self, secret: str | None) -> TokenRecord | None:
        """The active record ``secret`` names, or None."""
        if not secret or not secret.startswith(PREFIX):
            return None
        with self._reading():
            record = self._by_digest().get(_digest(secret))
        return record if record is not None and record.active else None

    def list(self) -> list[TokenRecord]:
        with self._reading():
            return sorted(self._by_digest().values(), key=lambda r: (r.route, r.issued_at))

    def revoke(self, token_id: str) -> TokenRecord | None:
        """Revoke the token with ``token_id``; None when there is none. Revoking twice keeps
        the first time."""
        with self._exclusive():
            tokens = self._read()
            for row in tokens.values():
                if row["id"] == token_id:
                    row.setdefault("revokedAt", None)
                    row["revokedAt"] = row["revokedAt"] or _now()
                    self._write(tokens)
                    return _record(row)
        return None


__all__ = ["ACTOR_KINDS", "PREFIX", "SCOPE_KEYS", "TokenRecord", "TokenStore"]
