"""The gateway's own state, beside GitHub: small, and mostly rebuildable.

``state.json`` holds bundle uploads, review records (G2), each repository's lane's last
``lane-heartbeat`` (``lanes``), the validations the gateway recorded in the last week
(``verifications``, which decide a merge before GitHub lists their check run), each consumer's
delivered events (G3), the write log behind the write budget, and seeded audit rows a fixture
supplies. Claims are not here: GitHub holds them and every read rebuilds them. The journal is
AFD's JSON Lines journal, one file per UTC day under ``journal/``, kept for
``journal.keepDays`` (default 365).
"""

from __future__ import annotations

import contextlib
import json
import os
import threading
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from afd.core.journal import (
    JournalEntry,
    JournalRange,
    JournalRecord,
    parse_journal,
    select_journal_range,
    serialize_journal_entry,
)

from botcore_factory.gateway.maintenance import Maintenance
from botcore_factory.gateway.reviews import review_key
from botcore_factory.gateway.write_gate import StateLock, WriteGate

STATE_KEYS = {
    "uploads",
    "reviews",
    "journal",
    "verifications",
    "lanes",
    "reservationState",
    "claimState",
}


class GatewayState:
    """One gateway process's state. Every route's host shares one instance, whose ``lock``
    serialises the gateway's writes (claims, budgets, uploads, reviews, cursors), so two
    callers can never race; one process is the single writer the proposal relies on. Keyed
    writes may overlap their GitHub calls through ``gate`` while their reads, decisions and
    records still run one at a time under ``lock`` (``write_gate``, #5373)."""

    def __init__(self, directory: Path) -> None:
        self.lock = StateLock()
        #: The write gate every route's host shares, made by the first ``write_gate`` call.
        self.gate: WriteGate | None = None
        self._gate_guard = threading.Lock()
        self.directory = directory
        self.path = directory / "state.json"
        self.journal_dir = directory / "journal"
        self._data = json.loads(self.path.read_text(encoding="utf-8")) if self.path.exists() else {}
        self._journal_sink: DailyJournalSink | None = None
        #: The update's hold on writes, read from ``maintenance/`` beside this file (#5040).
        self.maintenance = Maintenance(directory)

    @classmethod
    def seed(cls, directory: Path, fixture: dict[str, Any]) -> GatewayState:
        directory.mkdir(parents=True, exist_ok=True)
        data = {
            "uploads": fixture.get("uploads", {}),
            "reviews": {
                review_key(review.get("repo") or fixture["repositories"][0], review["head"]): review
                for review in fixture.get("reviews", [])
            },
            "verifications": fixture.get("verifications", {}),
            "lanes": fixture.get("lanes", {}),
            "reservations": fixture.get("reservationState", {}),
            "auditSeed": fixture["journal"] if isinstance(fixture.get("journal"), list) else [],
            "delivered": {},
            "writes": [],
            # Unresolved claims, their makers and recoveries, by their own state keys (#5501).
            **fixture.get("claimState", {}),
        }
        (directory / "state.json").write_text(json.dumps(data, indent=2), encoding="utf-8")
        return cls(directory)

    def write_gate(self, limit: int) -> WriteGate:
        """The one gate for every route's writes; the first call's ``limit`` holds."""
        with self._gate_guard:
            if self.gate is None:
                self.gate = WriteGate(limit)
            return self.gate

    def journal_sink(
        self, *, keep_days: int, clock: Callable[[], datetime] | None = None
    ) -> DailyJournalSink:
        """The one journal sink for ``journal/``, which every route's host shares so the
        journal has one ``seq`` numbering. The first call's ``keep_days`` and ``clock`` hold."""
        with self.lock:
            if self._journal_sink is None:
                self._journal_sink = DailyJournalSink(
                    self.journal_dir, keep_days=keep_days, clock=clock
                )
            return self._journal_sink

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def put(self, key: str, value: Any) -> None:
        self.put_many({key: value})

    def put_many(self, updates: dict[str, Any]) -> None:
        """Persist several top-level state keys in one atomic fsync+replace write."""
        candidate = {**self._data, **updates}
        self.directory.mkdir(parents=True, exist_ok=True)
        # Written beside it and moved over it, so a crash mid-write leaves the old file whole
        # rather than JSON the next start cannot read, and in-memory state only publishes once
        # the replace succeeds (#4976).
        partial = self.path.with_name(f"{self.path.name}.partial")
        with partial.open("w", encoding="utf-8") as file:
            file.write(json.dumps(candidate, indent=2))
            file.flush()
            os.fsync(file.fileno())  # On disk before the rename, so a power cut keeps one.
        os.replace(partial, self.path)
        self._data.update(updates)


def _journal_day(path: Path) -> date | None:
    try:
        return datetime.strptime(path.stem, "%Y-%m-%d").date()
    except ValueError:
        return None


def prune_journal(directory: Path, keep_days: int, *, now: datetime | None = None) -> list[str]:
    """Remove UTC day journal files older than ``keep_days`` (0 disables pruning), except the
    newest day file with a readable entry, which carries the journal's numbering on (a newer
    file a failed write left torn may hold none, lushly-dev/afd#3138).

    Best-effort per file: an ``OSError`` (such as a locked file on Windows) skips that file
    so retention never blocks gateway startup or drops a journal append on day rollover.
    """
    if keep_days <= 0 or not directory.exists():
        return []
    today = (now or datetime.now(UTC)).astimezone(UTC).date()
    cutoff = today - timedelta(days=keep_days - 1)
    removed: list[str] = []
    numbered = _newest_numbered(directory)
    for path in sorted(directory.glob("*.jsonl")):
        file_day = _journal_day(path)
        if file_day is not None and file_day < cutoff and path != numbered:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                continue
            removed.append(path.stem)
    return removed


class DailyJournalSink:
    """AFD's file journal rotated by UTC day: ``journal/YYYY-MM-DD.jsonl``.

    ``seq`` runs on across day files (each append follows the highest ``seq`` on disk), so a
    :class:`JournalRange` names one span of the whole journal. Keep one sink per directory,
    as :meth:`GatewayState.journal_sink` does: two would number apart. Files written before
    numbering ran across days keep their own, repeated numbers. A last line without a newline
    is handled as AFD's ``FileJournalSink`` does: kept if it is a whole entry, else cut.
    """

    def __init__(
        self,
        directory: Path,
        *,
        keep_days: int = 365,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.directory = directory
        self.keep_days = keep_days
        self._clock = clock or (lambda: datetime.now(UTC))
        # A threading lock: every route's host shares this sink, and an append does no await.
        self._lock = threading.Lock()
        self._day: str | None = None
        self._prefix = ""
        self._last_seq: int | None = None
        prune_journal(self.directory, self.keep_days, now=self._clock())

    async def append(self, record: JournalRecord) -> JournalEntry:
        try:
            moment = datetime.fromisoformat(record.timestamp.replace("Z", "+00:00"))
            if moment.tzinfo is None:
                moment = moment.replace(tzinfo=UTC)
        except ValueError:
            moment = self._clock()
        day = moment.astimezone(UTC).strftime("%Y-%m-%d")
        path = self.directory / f"{day}.jsonl"
        with self._lock:
            if day != self._day:
                prune_journal(self.directory, self.keep_days, now=moment)
                self._prefix = _mend_tail(path)
                self._day = day
            if self._last_seq is None:
                self._last_seq = _last_seq(self.directory)
            entry = JournalEntry.from_record(self._last_seq + 1, record)
            try:
                self.directory.mkdir(parents=True, exist_ok=True)
                with open(path, "a", encoding="utf-8", newline="") as file:
                    file.write(f"{self._prefix}{serialize_journal_entry(entry)}\n")
            except BaseException:
                # The line may be half written: the next append mends the file and reads the
                # numbering from disk again.
                self._day = self._last_seq = None
                raise
            self._prefix = ""
            self._last_seq = entry.seq
        return entry

    async def read(self, range: JournalRange | None = None) -> list[JournalEntry]:
        with self._lock:
            entries = [entry for path in _day_files(self.directory) for entry in _entries(path)]
        return select_journal_range(sorted(entries, key=lambda entry: entry.seq), range)


def _day_files(directory: Path) -> list[Path]:
    """The day files, oldest first (other ``.jsonl`` files are not the journal's)."""
    paths = directory.glob("*.jsonl") if directory.exists() else []
    return sorted(path for path in paths if _journal_day(path) is not None)


def _entries(path: Path) -> list[JournalEntry]:
    """A day file's entries, with a last line that lacks its newline but is a whole entry."""
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return []
    cut = data.rfind(b"\n") + 1
    entries = parse_journal(data[:cut].decode("utf-8"))
    # A last line that does not parse is a write that did not finish; the next append cuts it.
    with contextlib.suppress(UnicodeDecodeError, ValueError):
        entries += parse_journal(data[cut:].decode("utf-8"))
    return entries


def _has_entry(path: Path) -> bool:
    """Whether ``path`` holds a readable entry. A file that cannot be opened counts as one,
    so retention keeps it and never blocks startup or an append on it."""
    try:
        with open(path, "rb") as file:
            for raw in file:
                try:
                    if parse_journal(raw.decode("utf-8")):
                        return True
                except (UnicodeDecodeError, ValueError):
                    continue
    except OSError:
        return True
    return False


def _newest_numbered(directory: Path) -> Path | None:
    """The newest day file holding a readable entry, or None."""
    return next((path for path in reversed(_day_files(directory)) if _has_entry(path)), None)


def _last_seq(directory: Path) -> int:
    """The highest readable ``seq`` in the day files; 0 when there is none.

    Every line of every file counts, not only the newest's last: an entry stamped with an
    earlier day lands in that day's file, and a file from before numbering ran across days may
    hold another sink's higher numbers before its last line. Lines that do not parse are passed
    over, so one damaged file never stops the journal. Read once, at a sink's first append."""
    highest = 0
    for path in _day_files(directory):
        with open(path, "rb") as file:
            for raw in file:
                try:
                    entries = parse_journal(raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    continue
                highest = max([highest, *(entry.seq for entry in entries)])
    return highest


def _mend_tail(path: Path) -> str:
    """Ready ``path`` for an append: cut a last line that is not a whole entry, and return
    the newline to write first when that line is a whole entry that lacks its own."""
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return ""
    if not data or data.endswith(b"\n"):
        return ""
    cut = data.rfind(b"\n") + 1
    try:
        if parse_journal(data[cut:].decode("utf-8")):
            return "\n"
    except (UnicodeDecodeError, ValueError):
        pass
    os.truncate(path, cut)
    return ""


def read_journal(directory: Path, *, since: datetime | None = None) -> list[JournalEntry]:
    since_day = since.astimezone(UTC).date() if since is not None else None
    entries: list[JournalEntry] = []
    for path in sorted(directory.glob("*.jsonl")) if directory.exists() else []:
        if since_day is not None:
            file_day = _journal_day(path)
            if file_day is not None and file_day < since_day:
                continue
        text = path.read_text(encoding="utf-8")
        cut = text.rfind("\n") + 1
        entries += parse_journal(text[:cut])
    return entries


def journal_size(directory: Path) -> tuple[int, str | None]:
    files = sorted(directory.glob("*.jsonl")) if directory.exists() else []
    return sum(path.stat().st_size for path in files), (files[0].stem if files else None)
