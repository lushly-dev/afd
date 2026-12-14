"""The local trunk's change record store: one row per change, indexed and never pruned.

Stored as SQLite (``changes.sqlite3``) beside ``state.json`` in the repository's lane state
directory. Indexed by change id, branch, issue, landed commit and pull request; never made of
git refs. Each row holds structured JSON in ``data`` alongside the indexed columns so later
Local Trunk jobs can add fields without schema migrations.
"""

from __future__ import annotations

import contextlib
import copy
import json
import re
import sqlite3
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from botcore_factory.state import StateError

CHANGE_ID_RE = re.compile(r"^c-(\d+)$")
TERMINAL_CHANGE_STATES = frozenset({"landed", "reverted"})
DB_FILENAME = "changes.sqlite3"
DEFAULT_LIST_LIMIT = 20
MAX_LIST_LIMIT = 500

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS changes (
    change_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    state TEXT NOT NULL,
    landed_commit TEXT,
    landed_at TEXT,
    pr INTEGER,
    run_id TEXT,
    updated_at TEXT NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_branch ON changes (branch, seq DESC);
CREATE INDEX IF NOT EXISTS idx_changes_commit ON changes (landed_commit);
CREATE INDEX IF NOT EXISTS idx_changes_state ON changes (state, seq DESC);
CREATE INDEX IF NOT EXISTS idx_changes_pr ON changes (pr);
CREATE TABLE IF NOT EXISTS change_issues (
    issue INTEGER NOT NULL,
    change_id TEXT NOT NULL,
    closes INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (issue, change_id),
    FOREIGN KEY (change_id) REFERENCES changes (change_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_change_issues_issue ON change_issues (issue);
"""


@dataclass(frozen=True)
class ChangeSubmission:
    """Inputs for creating a new change record or updating an existing active one."""

    branch: str
    state: str
    head: str
    at: str
    base: str | None = None
    issues: Sequence[int | dict[str, Any]] = ()
    title: str | None = None
    body: str | None = None
    units: Sequence[str] = ()
    run_id: str | None = None
    change_id: str | None = None


@dataclass(frozen=True)
class RevertRecord:
    """Inputs for creating a new change record for an automatic trunk revert."""

    reverts: str
    branch: str
    title: str
    base: str
    at: str
    commit: str | None = None
    candidate: str | None = None
    tree: str | None = None
    state: str | None = None
    change_id: str | None = None
    run_id: str | None = None


def _parse_seq(change_id: str) -> int | None:
    match = CHANGE_ID_RE.fullmatch(change_id)
    return int(match.group(1)) if match else None


def normalize_issues(issues: Sequence[int | dict[str, Any]]) -> list[dict[str, Any]]:
    """Normalize issue entries to ``[{number, closes, ...}]`` without duplicates."""
    seen: set[int] = set()
    out: list[dict[str, Any]] = []
    for item in issues:
        if isinstance(item, int) and not isinstance(item, bool):
            number = item
            entry: dict[str, Any] = {"number": number, "closes": True}
        elif isinstance(item, dict) and isinstance(item.get("number"), int):
            number = int(item["number"])
            entry = {**item, "number": number, "closes": bool(item.get("closes", True))}
        else:
            continue
        if number < 1 or number in seen:
            continue
        seen.add(number)
        out.append(entry)
    return out


def _normalize_record(raw: dict[str, Any], *, at: str) -> dict[str, Any]:
    """Normalize a raw change record (from a fixture or command) into canonical stored shape."""
    record = copy.deepcopy(raw)
    change_id = str(record["change"])
    record["change"] = change_id
    record["branch"] = str(record.get("branch") or "")
    record["state"] = str(record.get("state") or "queued")
    record["issues"] = normalize_issues(record.get("issues") or [])
    record.setdefault("title", None)
    record.setdefault("units", [])
    record.setdefault("ejections", [])
    record.setdefault("evidence", [])
    record.setdefault("notes", [])
    record.setdefault("holds", [])
    record.setdefault("updatedAt", at)
    # Fixtures may give landed commit as top-level ``commit`` or nested ``landed: {commit, at}``.
    landed = record.get("landed")
    commit = record.pop("commit", None)
    if landed is None and isinstance(commit, str) and commit:
        record["landed"] = {"commit": commit, "at": record.get("landedAt") or at}
    elif isinstance(landed, dict) and landed.get("commit"):
        record["landed"] = {
            "commit": str(landed["commit"]),
            "at": str(landed.get("at") or at),
        }
    return record


class ChangeStore:
    """SQLite-backed store for Local Trunk change records beside ``state.json``."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.db_path = root / DB_FILENAME
        self._schema_ready = False

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        if self._schema_ready and self.db_path.exists():
            return
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.execute("PRAGMA synchronous = FULL")
        conn.executescript(_SCHEMA_SQL)
        self._schema_ready = True

    @contextlib.contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        if write:
            self.root.mkdir(parents=True, exist_ok=True)
        try:
            conn = sqlite3.connect(str(self.db_path), timeout=30.0, isolation_level=None)
        except sqlite3.Error as exc:
            raise StateError(f"Cannot open change store {self.db_path}: {exc}") from exc
        with contextlib.closing(conn):
            conn.row_factory = sqlite3.Row
            in_tx = False
            try:
                conn.execute("PRAGMA busy_timeout = 30000")
                conn.execute("PRAGMA foreign_keys = ON")
                if write:
                    self._ensure_schema(conn)
                    conn.execute("BEGIN IMMEDIATE")
                    in_tx = True
                yield conn
                if in_tx:
                    conn.execute("COMMIT")
                    in_tx = False
            except sqlite3.Error as exc:
                if in_tx:
                    with contextlib.suppress(sqlite3.Error):
                        conn.execute("ROLLBACK")
                raise StateError(f"Change store error in {self.db_path}: {exc}") from exc
            except BaseException:
                if in_tx:
                    with contextlib.suppress(sqlite3.Error):
                        conn.execute("ROLLBACK")
                raise

    def _exists(self) -> bool:
        return self.db_path.exists()

    def _next_seq(self, conn: sqlite3.Connection) -> int:
        row = conn.execute("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM changes").fetchone()
        return int(row["max_seq"]) + 1 if row is not None else 1

    def _write_row(
        self, conn: sqlite3.Connection, record: dict[str, Any], *, seq: int | None = None
    ) -> dict[str, Any]:
        change_id = str(record["change"])
        existing = conn.execute(
            "SELECT seq FROM changes WHERE change_id = ?", (change_id,)
        ).fetchone()
        if existing is not None:
            resolved_seq = int(existing["seq"])
        elif seq is not None:
            resolved_seq = seq
        else:
            parsed = _parse_seq(change_id)
            resolved_seq = parsed if parsed is not None else self._next_seq(conn)
        landed = record.get("landed")
        landed_commit = (
            str(landed["commit"]) if isinstance(landed, dict) and landed.get("commit") else None
        )
        landed_at = str(landed["at"]) if isinstance(landed, dict) and landed.get("at") else None
        pr_val = record.get("pullRequest")
        pr_num: int | None = None
        if isinstance(pr_val, int) and not isinstance(pr_val, bool):
            pr_num = pr_val
        elif isinstance(pr_val, dict) and isinstance(pr_val.get("number"), int):
            pr_num = int(pr_val["number"])
        payload = json.dumps(record, sort_keys=True)
        conn.execute(
            """
            INSERT INTO changes (
                change_id, seq, branch, state, landed_commit, landed_at, pr, run_id, updated_at,
                data
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(change_id) DO UPDATE SET
                branch = excluded.branch,
                state = excluded.state,
                landed_commit = excluded.landed_commit,
                landed_at = excluded.landed_at,
                pr = excluded.pr,
                run_id = excluded.run_id,
                updated_at = excluded.updated_at,
                data = excluded.data
            """,
            (
                change_id,
                resolved_seq,
                record["branch"],
                record["state"],
                landed_commit,
                landed_at,
                pr_num,
                record.get("runId"),
                record["updatedAt"],
                payload,
            ),
        )
        conn.execute("DELETE FROM change_issues WHERE change_id = ?", (change_id,))
        for issue in record.get("issues") or []:
            conn.execute(
                "INSERT INTO change_issues (issue, change_id, closes) VALUES (?, ?, ?)",
                (int(issue["number"]), change_id, 1 if issue.get("closes", True) else 0),
            )
        return copy.deepcopy(record)

    @staticmethod
    def _decode(row: sqlite3.Row) -> dict[str, Any]:
        loaded: dict[str, Any] = json.loads(row["data"])
        return loaded

    def upsert(self, raw: dict[str, Any], *, at: str) -> dict[str, Any]:
        """Insert or replace one change record by its ``change`` id."""
        record = _normalize_record(raw, at=at)
        with self._connect(write=True) as conn:
            return self._write_row(conn, record)

    def seed(self, raw_changes: Sequence[dict[str, Any]], *, at: str) -> list[dict[str, Any]]:
        """Seed initial change records (e.g. from a scenario fixture)."""
        if not raw_changes:
            return []
        seeded: list[dict[str, Any]] = []
        with self._connect(write=True) as conn:
            for item in raw_changes:
                record = _normalize_record(item, at=at)
                seeded.append(self._write_row(conn, record))
        return seeded

    def _allocate_change_id(
        self, conn: sqlite3.Connection, preferred: str | None = None
    ) -> tuple[str, int]:
        seq = self._next_seq(conn)
        if preferred:
            exists = conn.execute(
                "SELECT 1 FROM changes WHERE change_id = ?", (preferred,)
            ).fetchone()
            if exists is None:
                parsed = _parse_seq(preferred)
                if parsed is not None:
                    seq_used = conn.execute(
                        "SELECT 1 FROM changes WHERE seq = ?", (parsed,)
                    ).fetchone()
                    if seq_used is None:
                        return preferred, parsed
                return preferred, seq
        while True:
            assigned = f"c-{seq}"
            exists = conn.execute(
                "SELECT 1 FROM changes WHERE change_id = ?", (assigned,)
            ).fetchone()
            if exists is None:
                return assigned, seq
            seq += 1

    def create_or_reuse_for_branch(self, submission: ChangeSubmission) -> dict[str, Any]:
        """Assign a new ``c-<n>`` id for ``branch`` or reuse its active/ejected change id.

        Permanent terminal records (``landed`` or ``reverted``) are never overwritten, even
        when ``submission.change_id`` names one; a fresh change id is minted instead.
        """
        with self._connect(write=True) as conn:
            existing: dict[str, Any] | None = None
            terminal_requested = False
            if submission.change_id:
                row = conn.execute(
                    "SELECT data FROM changes WHERE change_id = ?", (submission.change_id,)
                ).fetchone()
                if row is not None:
                    candidate = self._decode(row)
                    if candidate.get("state") in TERMINAL_CHANGE_STATES:
                        terminal_requested = True
                    else:
                        existing = candidate
            if existing is None:
                row = conn.execute(
                    "SELECT data FROM changes WHERE branch = ? ORDER BY seq DESC LIMIT 1",
                    (submission.branch,),
                ).fetchone()
                if row is not None:
                    candidate = self._decode(row)
                    if candidate.get("state") not in TERMINAL_CHANGE_STATES:
                        existing = candidate
            if existing is not None:
                record = existing
                record["state"] = submission.state
                record["head"] = submission.head
                if submission.base is not None:
                    record["base"] = submission.base
                if submission.title is not None:
                    record["title"] = submission.title
                if submission.body is not None:
                    record["body"] = submission.body
                if submission.issues:
                    record["issues"] = normalize_issues(submission.issues)
                if submission.units:
                    record["units"] = list(submission.units)
                if submission.run_id is not None:
                    record["runId"] = submission.run_id
                record["updatedAt"] = submission.at
                return self._write_row(conn, record)
            preferred = None if terminal_requested else submission.change_id
            assigned, seq = self._allocate_change_id(conn, preferred=preferred)
            record = _normalize_record(
                {
                    "change": assigned,
                    "branch": submission.branch,
                    "state": submission.state,
                    "head": submission.head,
                    "base": submission.base,
                    "title": submission.title,
                    "issues": list(submission.issues),
                    "units": list(submission.units),
                    "runId": submission.run_id,
                    "createdAt": submission.at,
                    "updatedAt": submission.at,
                    **({"body": submission.body} if submission.body is not None else {}),
                },
                at=submission.at,
            )
            return self._write_row(conn, record, seq=seq)

    def record_ejection(
        self,
        change_id: str,
        *,
        attempt: int,
        cause: str,
        detail: str,
        at: str,
        log: str | None = None,
        excused: str | None = None,
        unit: str | None = None,
    ) -> dict[str, Any] | None:
        """Mark ``change_id`` ejected and append the ejection to its permanent record."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            entry: dict[str, Any] = {
                "attempt": attempt,
                "cause": cause,
                "detail": detail,
                "at": at,
            }
            if log is not None:
                entry["log"] = log
                entry["logPath"] = log
            if excused is not None:
                entry["excused"] = excused
            if unit is not None:
                entry["unit"] = unit
            record.setdefault("ejections", []).append(entry)
            record["state"] = "ejected"
            record["updatedAt"] = at
            return self._write_row(conn, record)

    def next_change_id(self) -> str:
        """Preview the next ``c-<n>`` id without writing a row (caller holds the lane lock)."""
        if not self._exists():
            return "c-1"
        with self._connect() as conn:
            assigned, _ = self._allocate_change_id(conn)
            return assigned

    def create_revert(self, spec: RevertRecord) -> dict[str, Any]:
        """Allocate or update a ``c-<n>`` change record for an automatic revert."""
        with self._connect(write=True) as conn:
            seq: int | None = None
            assigned: str
            if spec.change_id:
                existing = conn.execute(
                    "SELECT seq, state FROM changes WHERE change_id = ?", (spec.change_id,)
                ).fetchone()
                if existing is not None and existing["state"] not in TERMINAL_CHANGE_STATES:
                    assigned = spec.change_id
                    seq = int(existing["seq"])
                else:
                    assigned, seq = self._allocate_change_id(conn, preferred=spec.change_id)
            else:
                assigned, seq = self._allocate_change_id(conn)
            resolved_state = spec.state or ("landed" if spec.commit else "ready")
            raw: dict[str, Any] = {
                "change": assigned,
                "branch": spec.branch,
                "state": resolved_state,
                "base": spec.base,
                "title": spec.title,
                "reverts": spec.reverts,
                "issues": [],
                "units": [],
                "runId": spec.run_id,
                "createdAt": spec.at,
                "updatedAt": spec.at,
            }
            if spec.candidate:
                raw["candidate"] = spec.candidate
            if spec.commit:
                raw["landed"] = {"commit": spec.commit, "at": spec.at}
            if spec.tree:
                raw["tree"] = spec.tree
            record = _normalize_record(raw, at=spec.at)
            return self._write_row(conn, record, seq=seq)

    def find_revert_for(self, reverts: str) -> dict[str, Any] | None:
        """Return the newest ``reverting`` or ``landed`` revert record for ``reverts``, if any."""
        if not self._exists():
            return None
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT data FROM changes WHERE state IN ('reverting', 'landed') ORDER BY seq DESC"
            ).fetchall()
            for row in rows:
                rec = self._decode(row)
                if rec.get("reverts") == reverts:
                    return rec
            return None

    def record_reverted(
        self,
        change_id: str,
        *,
        reverted_by: str,
        attempt: int,
        cause: str,
        detail: str,
        at: str,
        log: str | None = None,
        unit: str | None = None,
    ) -> dict[str, Any] | None:
        """Mark ``change_id`` reverted by ``reverted_by`` and append its slow-tier ejection."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            entry: dict[str, Any] = {
                "attempt": attempt,
                "cause": cause,
                "detail": detail,
                "at": at,
            }
            if log is not None:
                entry["log"] = log
                entry["logPath"] = log
            if unit is not None:
                entry["unit"] = unit
            record.setdefault("ejections", []).append(entry)
            record["state"] = "reverted"
            record["revertedBy"] = reverted_by
            if record.get("issues"):
                record["claim"] = "held"
            record["updatedAt"] = at
            return self._write_row(conn, record)

    def record_settlement(
        self,
        change_id: str,
        *,
        at: str,
        claim: str = "released",
        note: str | None = None,
        notes: Sequence[str] = (),
    ) -> dict[str, Any] | None:
        """Record that the full suite passed ``change_id`` and settled its issues/claims."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            if record.get("issues"):
                record["claim"] = claim
            record["settledAt"] = at
            all_notes = [*(notes or ()), *([note] if note else ())]
            for item in all_notes:
                if item:
                    record.setdefault("notes", []).append(
                        {"kind": "context", "text": item, "at": at}
                    )
            record["updatedAt"] = at
            return self._write_row(conn, record)

    def record_landing(
        self,
        change_id: str,
        *,
        commit: str,
        at: str,
        base: str | None = None,
        tree: str | None = None,
    ) -> dict[str, Any] | None:
        """Mark ``change_id`` landed on ``main`` with its commit SHA and timestamp."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            record["state"] = "landed"
            record["landed"] = {"commit": commit, "at": at}
            if base is not None:
                record["base"] = base
            if tree is not None:
                record["tree"] = tree
            record["updatedAt"] = at
            return self._write_row(conn, record)

    def record_evidence(
        self,
        change_id: str,
        evidence: Sequence[dict[str, Any]],
        *,
        at: str,
        units: Sequence[str] | None = None,
    ) -> dict[str, Any] | None:
        """Store the affected units' check evidence on ``change_id``."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            record["evidence"] = [dict(item) for item in evidence]
            if units is not None:
                record["units"] = list(units)
            record["updatedAt"] = at
            return self._write_row(conn, record)

    def set_state(
        self, change_id: str, state: str, *, at: str, **extra: Any
    ) -> dict[str, Any] | None:
        """Update a change's state (e.g. ``validating``, ``ready``) and optional fields."""
        with self._connect(write=True) as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            if row is None:
                return None
            record = self._decode(row)
            record["state"] = state
            record["updatedAt"] = at
            for key, value in extra.items():
                if value is not None:
                    record[key] = value
            return self._write_row(conn, record)

    def get(self, change_id: str) -> dict[str, Any] | None:
        """Fetch one change by its ``change`` id, or None."""
        if not self._exists():
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT data FROM changes WHERE change_id = ?", (change_id,)
            ).fetchone()
            return self._decode(row) if row is not None else None

    def find_by_branch(self, branch: str) -> list[dict[str, Any]]:
        """All changes for ``branch``, newest first."""
        if not self._exists():
            return []
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT data FROM changes WHERE branch = ? ORDER BY seq DESC", (branch,)
            ).fetchall()
            return [self._decode(row) for row in rows]

    def find_by_issue(self, issue: int) -> list[dict[str, Any]]:
        """All changes linked to ``issue``, newest first."""
        if not self._exists():
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT c.data FROM changes c
                JOIN change_issues ci ON ci.change_id = c.change_id
                WHERE ci.issue = ?
                ORDER BY c.seq DESC
                """,
                (issue,),
            ).fetchall()
            return [self._decode(row) for row in rows]

    def find_by_commit(self, commit: str) -> list[dict[str, Any]]:
        """All changes that landed at ``commit``, newest first."""
        if not self._exists():
            return []
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT data FROM changes WHERE landed_commit = ? ORDER BY seq DESC", (commit,)
            ).fetchall()
            return [self._decode(row) for row in rows]

    def find_by_pr(self, pr: int) -> list[dict[str, Any]]:
        """All changes imported from or linked to pull request ``pr``, newest first."""
        if not self._exists():
            return []
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT data FROM changes WHERE pr = ? ORDER BY seq DESC", (pr,)
            ).fetchall()
            return [self._decode(row) for row in rows]

    def all_changes(self) -> list[dict[str, Any]]:
        """Every stored change, newest first."""
        if not self._exists():
            return []
        with self._connect() as conn:
            rows = conn.execute("SELECT data FROM changes ORDER BY seq DESC").fetchall()
            return [self._decode(row) for row in rows]
