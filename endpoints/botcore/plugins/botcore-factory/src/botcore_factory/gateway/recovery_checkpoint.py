"""Offline private checkpoints for retained scopes. No gateway route or production issuer."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from botcore_factory import scope_hold
from botcore_factory.gateway.admission import parse_time_ns, strict_equal
from botcore_factory.gateway.state import GatewayState
from botcore_factory.runtime import Refusal

Binding = dict[str, Any]
# Bound the entire retained file to the gateway's single bundle upload ceiling.
MAX_CHECKPOINT_BYTES = 512 * 1024 * 1024


@dataclass(frozen=True)
class Pin:
    """Supplied independently of the checkpoint, including after state loss."""

    operation: str
    generation: int
    incarnation: str
    revision: str
    head: str
    tree: str
    digest: str


@dataclass(frozen=True)
class Observation:
    """Independent current assignment and latest private lane journal under exclusion."""

    pin: Pin
    now: str
    valid_until: str
    lane: Binding


Reader = Callable[[str], Observation]


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _require(condition: bool) -> None:
    if not condition:
        raise ValueError("Incomplete recovery evidence")


def _text(value: Any) -> bool:
    return type(value) is str and bool(value.strip())


def manifest(
    hold: Binding, tree: str, generation: int, incarnation: str, revision: str, bundle: bytes
) -> bytes:
    """Canonical, versioned non-secret fields only. Never copy a whole cell or token."""
    _require(
        set(hold)
        == {
            "proof",
            "repo",
            "scope",
            "branch",
            "head",
            "run",
            "state",
            "at",
            "claimUntil",
            "resumes",
            "binding",
        }
    )
    binding = hold["binding"]
    _require(
        set(binding)
        == {
            "branch",
            "issues",
            "thread",
            "writer",
            "worktree",
            "plan",
            "machine",
            "claimMachine",
            "leaseUntil",
            "registeredAt",
        }
    )
    _require(all(_text(v) for k, v in hold.items() if k not in ("binding", "resumes")))
    _require(all(_text(v) for k, v in binding.items() if k != "issues"))
    members = binding["issues"]
    _require(
        type(members) is list
        and bool(members)
        and all(type(n) is int and n > 0 for n in members)
        and len(set(members)) == len(members)
    )
    _require(
        hold["branch"] == binding["branch"]
        and hold["state"] == scope_hold.HELD
        and hold["resumes"] is None
    )
    _require(type(generation) is int and generation > 0 and _text(incarnation) and _text(revision))
    _require(all(re.fullmatch("[0-9a-f]{40}", oid) is not None for oid in (tree, hold["head"])))
    registered, leased, at, until = [
        parse_time_ns(t)
        for t in (binding["registeredAt"], binding["leaseUntil"], hold["at"], hold["claimUntil"])
    ]
    _require(
        registered is not None
        and leased is not None
        and at is not None
        and until is not None
        and registered <= at < until
        and registered < leased
    )
    return json.dumps(
        dict(
            version=2,
            hold=hold,
            tree=tree,
            generation=generation,
            claimIncarnation=incarnation,
            revision=revision,
            objects=_sha(bundle),
        ),
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode()


def _check_target(lane: Binding, cell: Binding, hold: Binding, pin: Pin) -> None:
    """Match the independent recovery pin to the private finalization target (#5090)."""
    digest = scope_hold.target(hold, pin.incarnation, pin.revision)
    expected = dict(incarnation=pin.incarnation, revision=pin.revision, target=digest)
    row = lane["scopePins"][pin.operation]
    records = lane.get("scopeFinalizations", {})
    _require(isinstance(records, dict))
    opened = any(event.get("scopeTarget") == digest for event in lane["events"])
    if opened or "published" in row or "scopeRelease" in cell or pin.operation in records:
        _require(cell.get("scopeRelease") == digest and records.get(pin.operation) == digest)
        expected["published"] = digest
    _require(strict_equal(row, expected))


def _time(value: str) -> int:
    parsed = parse_time_ns(value)
    if parsed is None:
        raise ValueError("Invalid checkpoint timestamp")
    return parsed


def _observe(read: Reader, pin: Pin, hold: Binding, *, committed: bool) -> tuple[int, int]:
    _require(pin.operation == hold["proof"] and pin.head == hold["head"])
    fresh = read(pin.operation)
    _require(strict_equal(vars(pin), vars(fresh.pin)))
    now = parse_time_ns(fresh.now)
    if now is None:
        raise ValueError("Missing current time")
    deadline = min(_time(fresh.valid_until), _time(hold["claimUntil"]))
    _require(now < deadline)
    if committed:
        lane = fresh.lane
        cell = scope_hold._check_cell(lane, hold["branch"], resume=True)
        _require(lane["lane"]["runId"] == hold["run"] and cell.get("head", pin.head) == pin.head)
        _require(now >= _time(hold["at"]))
        _require(
            strict_equal(cell["scopeHold"], hold)
            and strict_equal(lane["scopeTransitions"][pin.operation], hold)
        )
        _require(all(strict_equal(cell[k], v) for k, v in hold["binding"].items()))
        _check_target(lane, cell, hold, pin)
    return now, deadline


def _private(path: Path, kind: int) -> None:
    mode = path.lstat().st_mode
    _require(stat.S_IFMT(mode) == kind and (os.name == "nt" or not (mode & 0o077)))


def _sync(directory: Path) -> None:
    if os.name != "nt":
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
        fd = os.open(directory, flags)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _path(state: GatewayState, pin: Pin) -> Path:
    return state.directory / "checkpoints" / _sha(pin.operation.encode())


@contextmanager
def _pending(path: Path, data: bytes) -> Iterator[Path]:
    partial = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            partial = Path(f.name)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        yield partial
    finally:
        if partial is not None:
            partial.unlink(missing_ok=True)


def _read(path: Path) -> bytes:
    _private(path.parent, stat.S_IFDIR)
    _private(path, stat.S_IFREG)
    size = path.stat().st_size
    _require(size <= MAX_CHECKPOINT_BYTES)
    with path.open("rb") as stream:
        data = stream.read(size + 1)
    _require(len(data) == size)
    return data


def _decode(pin: Pin, data: bytes) -> tuple[Binding, bytes]:
    record, sep, objects = data.partition(b"\n")
    _require(bool(sep) and bool(objects) and _sha(record) == pin.digest)
    hold = json.loads(record)["hold"]
    _require(
        record == manifest(hold, pin.tree, pin.generation, pin.incarnation, pin.revision, objects)
    )
    return hold, objects


def _git(repo: Path, *args: str) -> str:
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_NO_REPLACE_OBJECTS="1",
        GIT_ALLOW_PROTOCOL="file",
    )
    return subprocess.run(
        ["git", *args], cwd=repo, env=env, capture_output=True, check=True, timeout=60, text=True
    ).stdout.strip()


def _verify(directory: Path, hold: Binding, pin: Pin, objects: bytes) -> None:
    # The bundle must include its complete history. No fallback remote or alternate.
    with tempfile.TemporaryDirectory(dir=directory) as scratch:
        root = Path(scratch)
        repo = root / "isolated"
        bundle = root / "retained.bundle"
        bundle.write_bytes(objects)
        _git(root, "init", "-q", "--bare", "--template=", str(repo))
        ref = "refs/heads/" + hold["branch"]
        _git(repo, "check-ref-format", ref)
        _git(repo, "bundle", "verify", str(bundle))
        _require(_git(repo, "bundle", "list-heads", str(bundle)) == f"{pin.head} {ref}")
        _git(repo, "bundle", "unbundle", str(bundle))
        _git(repo, "update-ref", ref, pin.head)
        _git(repo, "fsck", "--full", "--strict", "--no-reflogs")
        _require(_git(repo, "rev-parse", ref + "^{commit}") == pin.head)
        _require(_git(repo, "rev-parse", ref + "^{tree}") == pin.tree)


_FAILURES = (
    Refusal,
    OSError,
    subprocess.SubprocessError,
    ValueError,
    KeyError,
    TypeError,
    AttributeError,
    OverflowError,
)


def stage(state: GatewayState, read: Reader, pin: Pin, record: bytes, objects: bytes) -> bool:
    """Persist one operation idempotently. Even a successful stage is never readiness."""
    with state.lock:
        try:
            _require(len(record) + 1 + len(objects) <= MAX_CHECKPOINT_BYTES)
            data = record + b"\n" + objects
            hold, bundle = _decode(pin, data)
            start, deadline = _observe(read, pin, hold, committed=False)
            path = _path(state, pin)
            path.parent.mkdir(mode=0o700, exist_ok=True)
            _private(path.parent, stat.S_IFDIR)
            _sync(state.directory)
            if path.exists() or path.is_symlink():
                _require(_read(path) == data)
            else:
                _verify(path.parent, hold, pin, bundle)
                with _pending(path, data) as partial:
                    observed, expires = _observe(read, pin, hold, committed=False)
                    _require(start <= observed < deadline)
                    start, deadline = observed, min(expires, deadline)
                    os.replace(partial, path)
            _sync(path.parent)
            end, _ = _observe(read, pin, hold, committed=False)
            return start <= end < deadline
        except _FAILURES:
            return False


def ready(state: GatewayState, read: Reader, pin: Pin) -> bool:
    """Reconstruct privately from retained bytes, then recheck the current journal."""
    with state.lock:
        try:
            path = _path(state, pin)
            data = _read(path)
            hold, bundle = _decode(pin, data)
            start, deadline = _observe(read, pin, hold, committed=True)
            _verify(path.parent, hold, pin, bundle)
            _sync(state.directory)
            _sync(path.parent)
            _require(_read(path) == data)
            end, _ = _observe(read, pin, hold, committed=True)
            return start <= end < deadline
        except _FAILURES:
            return False


@dataclass(frozen=True)
class Disposition:
    """Current terminal decision and complete reference set from a trusted supplier.

    The supplier holds exclusion through the replacement. An unavailable or
    incomplete reference inventory must never be represented as an empty tuple.
    """

    pin: Pin
    outcome: str
    references: tuple[str, ...] | None
    now: str
    valid_until: str


def _terminal(row: Disposition, pin: Pin) -> tuple[int, int]:
    _require(strict_equal(vars(row.pin), vars(pin)))
    _require(row.outcome in ("landed", "resumed") and row.references == ())
    now, deadline = parse_time_ns(row.now), parse_time_ns(row.valid_until)
    if now is None or deadline is None or now >= deadline:
        raise ValueError("Stale disposition")
    return now, deadline


def cleanup(state: GatewayState, read: Callable[[str], Disposition], pin: Pin) -> bool:
    """Replace only a definitively unreferenced checkpoint with a replay barrier."""
    with state.lock:
        try:
            path = _path(state, pin)
            first = read(pin.operation)
            start, deadline = _terminal(first, pin)
            marker = (
                b"retired-v1 "
                + _sha(json.dumps([vars(pin), first.outcome], sort_keys=True).encode()).encode()
            )
            original = _read(path)
            if original != marker:
                hold, _ = _decode(pin, original)
                _require(hold["proof"] == pin.operation and hold["head"] == pin.head)
                _require(start >= _time(hold["at"]))
            else:
                _sync(path.parent)
                return True

            with _pending(path, marker) as pending:
                _require(_read(path) == original)
                last = read(pin.operation)
                end, _ = _terminal(last, pin)
                _require(first.outcome == last.outcome and start <= end < deadline)
                os.replace(pending, path)
                _sync(path.parent)
                return True
        except _FAILURES:
            return False
