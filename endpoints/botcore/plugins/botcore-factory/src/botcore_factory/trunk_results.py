"""Digest-keyed check result store for Local Trunk unit checks.

Stored as SQLite (``results.sqlite3``) beside ``changes.sqlite3`` and ``state.json``.
Only the lane writes a result; no command exposes writing or editing stored results.

In T1, a stored result is reused only for the change it was run for (its repairs, and
moves of ``main``). Reuse across distinct changes is a T2 capability. Unscoped rows
(``change_id == ""``) exist only when seeded by a scenario fixture or baseline state.
"""

from __future__ import annotations

import contextlib
import sqlite3
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from botcore_factory.state import StateError

RESULTS_DB_FILENAME = "results.sqlite3"
CheckOutcome = Literal["passed", "failed"]
_VALID_OUTCOMES = frozenset({"passed", "failed"})

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS check_results (
    check_name TEXT NOT NULL,
    digest TEXT NOT NULL,
    change_id TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL,
    result TEXT NOT NULL,
    detail TEXT,
    log_path TEXT,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (check_name, digest, change_id)
);
CREATE INDEX IF NOT EXISTS idx_check_results_lookup
    ON check_results (check_name, digest);
CREATE INDEX IF NOT EXISTS idx_check_results_unit
    ON check_results (unit, check_name);
"""


@dataclass(frozen=True)
class CheckResult:
    """One stored unit-check result keyed by ``(check, digest)``."""

    check: str
    digest: str
    unit: str
    result: CheckOutcome
    change_id: str = ""
    detail: str | None = None
    log_path: str | None = None
    recorded_at: str = ""


class ResultStore:
    """SQLite-backed store of ``(check, digest) -> passed | failed`` with log paths."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.db_path = root / RESULTS_DB_FILENAME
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
            raise StateError(f"Cannot open result store {self.db_path}: {exc}") from exc
        with contextlib.closing(conn):
            conn.row_factory = sqlite3.Row
            in_tx = False
            try:
                conn.execute("PRAGMA busy_timeout = 30000")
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
                raise StateError(f"Result store error in {self.db_path}: {exc}") from exc
            except BaseException:
                if in_tx:
                    with contextlib.suppress(sqlite3.Error):
                        conn.execute("ROLLBACK")
                raise

    def _exists(self) -> bool:
        return self.db_path.exists()

    @staticmethod
    def _decode(row: sqlite3.Row) -> CheckResult:
        outcome = str(row["result"])
        typed: CheckOutcome = "passed" if outcome == "passed" else "failed"
        return CheckResult(
            check=str(row["check_name"]),
            digest=str(row["digest"]),
            unit=str(row["unit"]),
            result=typed,
            change_id=str(row["change_id"]),
            detail=str(row["detail"]) if row["detail"] is not None else None,
            log_path=str(row["log_path"]) if row["log_path"] is not None else None,
            recorded_at=str(row["recorded_at"]),
        )

    def put(
        self,
        check: str,
        digest: str,
        *,
        unit: str,
        result: CheckOutcome,
        change_id: str,
        at: str,
        detail: str | None = None,
        log_path: str | None = None,
    ) -> CheckResult:
        """Record one ``(check, digest)`` result written by the lane."""
        if not check or not digest or not unit:
            raise ValueError("check, digest and unit must be non-empty strings")
        if result not in _VALID_OUTCOMES:
            raise ValueError(f"result must be 'passed' or 'failed'; got {result!r}")
        with self._connect(write=True) as conn:
            conn.execute(
                """
                INSERT INTO check_results (
                    check_name, digest, change_id, unit, result, detail, log_path, recorded_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(check_name, digest, change_id) DO UPDATE SET
                    unit = excluded.unit,
                    result = excluded.result,
                    detail = excluded.detail,
                    log_path = excluded.log_path,
                    recorded_at = excluded.recorded_at
                """,
                (check, digest, change_id, unit, result, detail, log_path, at),
            )
        return CheckResult(
            check=check,
            digest=digest,
            unit=unit,
            result=result,
            change_id=change_id,
            detail=detail,
            log_path=log_path,
            recorded_at=at,
        )

    def get(
        self,
        check: str,
        digest: str,
        *,
        change_id: str | None = None,
    ) -> CheckResult | None:
        """Look up a stored result for ``(check, digest)`` under T1 change scoping.

        Matches a row stored for ``change_id`` first, then an unscoped seeded row
        (``change_id == ''``). Never returns a result recorded for a different change.
        """
        if not self._exists():
            return None
        with self._connect() as conn:
            if change_id:
                row = conn.execute(
                    """
                    SELECT * FROM check_results
                    WHERE check_name = ? AND digest = ? AND change_id = ?
                    """,
                    (check, digest, change_id),
                ).fetchone()
                if row is not None:
                    return self._decode(row)
            row = conn.execute(
                """
                SELECT * FROM check_results
                WHERE check_name = ? AND digest = ? AND change_id = ''
                """,
                (check, digest),
            ).fetchone()
            return self._decode(row) if row is not None else None

    def seed(self, raw_results: Sequence[dict[str, Any]], *, at: str) -> list[CheckResult]:
        """Seed initial results (e.g. from a Local Trunk scenario fixture)."""
        if not raw_results:
            return []
        seeded: list[CheckResult] = []
        with self._connect(write=True) as conn:
            for item in raw_results:
                check = str(item.get("check") or "")
                digest = str(item.get("digest") or "")
                unit = str(item.get("unit") or "")
                raw_outcome = str(item.get("result") or "")
                if not check or not digest or not unit or raw_outcome not in _VALID_OUTCOMES:
                    continue
                outcome: CheckOutcome = "passed" if raw_outcome == "passed" else "failed"
                change_id = str(item.get("change") or "")
                detail = str(item["detail"]) if item.get("detail") is not None else None
                log_path = str(item["logPath"]) if item.get("logPath") is not None else None
                recorded_at = str(item.get("at") or at)
                conn.execute(
                    """
                    INSERT INTO check_results (
                        check_name, digest, change_id, unit, result, detail, log_path, recorded_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(check_name, digest, change_id) DO UPDATE SET
                        unit = excluded.unit,
                        result = excluded.result,
                        detail = excluded.detail,
                        log_path = excluded.log_path,
                        recorded_at = excluded.recorded_at
                    """,
                    (check, digest, change_id, unit, outcome, detail, log_path, recorded_at),
                )
                seeded.append(
                    CheckResult(
                        check=check,
                        digest=digest,
                        unit=unit,
                        result=outcome,
                        change_id=change_id,
                        detail=detail,
                        log_path=log_path,
                        recorded_at=recorded_at,
                    )
                )
        return seeded
