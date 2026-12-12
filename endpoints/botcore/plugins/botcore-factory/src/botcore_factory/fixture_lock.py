"""In-memory/fixture-backed shared host validation lock (split out of ``fixture_parts``)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from botcore_factory.validation_lock import (
    DEFAULT_LANE,
    apply_check_available,
    apply_reconcile,
    apply_release,
    apply_set_job,
    apply_try_acquire,
    apply_withdraw_waiter,
    empty_lock_state,
    prune_lock_state,
    validate_lock_state,
)
from botcore_factory.world import WorldError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld


def _fail_host_lock(store: FixtureWorld) -> None:
    outcomes = store.data.get("outcomes")
    found = outcomes.get("hostLock") if isinstance(outcomes, dict) else None
    result = "ok" if found is None else str(found)
    if result.startswith("fail"):
        raise WorldError(result.removeprefix("fail").lstrip(": ") or "hostLock failed")


class FixtureValidationLock:
    """In-memory/fixture-backed shared host validation lock, never touching ~/.cache."""

    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def _read(self) -> dict[str, Any]:
        _fail_host_lock(self.store)
        raw = self.store.data.get("hostLock")
        if raw is None:
            return empty_lock_state()
        return validate_lock_state(raw, "fixture hostLock")

    def _write(self, state: dict[str, Any]) -> None:
        self.store.data["hostLock"] = state
        self.store.save()

    def check_available(
        self,
        repository: str,
        pid: int,
        *,
        register_waiter: bool = True,
        lane: str = DEFAULT_LANE,
    ) -> dict[str, Any] | None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after, blocker = apply_check_available(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            repository=repository,
            pid=pid,
            register_waiter=register_waiter,
            lane=lane,
        )
        if after != before:
            self._write(after)
        return blocker

    def try_acquire(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        *,
        lane: str = DEFAULT_LANE,
    ) -> dict[str, Any] | None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after, blocker = apply_try_acquire(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            hold_id=hold_id,
            repository=repository,
            pid=pid,
            lane=lane,
        )
        if after != before:
            self._write(after)
        return blocker

    def set_job(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        job_pid: int | None,
        job_started_at: float | None,
        *,
        lane: str = DEFAULT_LANE,
    ) -> None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after = apply_set_job(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            hold_id=hold_id,
            caller=(lane, repository, pid),
            job=(job_pid, job_started_at),
        )
        if after != before:
            self._write(after)

    def release(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        *,
        lane: str = DEFAULT_LANE,
    ) -> None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after = apply_release(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            hold_id=hold_id,
            repository=repository,
            pid=pid,
            lane=lane,
        )
        if after != before:
            self._write(after)

    def reconcile(
        self,
        repository: str,
        pid: int,
        active_hold_ids: Sequence[str],
        *,
        lane: str = DEFAULT_LANE,
    ) -> None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after = apply_reconcile(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            repository=repository,
            pid=pid,
            active_hold_ids=active_hold_ids,
            lane=lane,
        )
        if after != before:
            self._write(after)

    def withdraw_waiter(
        self,
        repository: str,
        pid: int,
        *,
        lane: str = DEFAULT_LANE,
    ) -> None:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        before = self._read()
        after = apply_withdraw_waiter(
            before,
            FixtureProcesses(self.store),
            FixtureClock(self.store).now(),
            repository=repository,
            pid=pid,
            lane=lane,
        )
        if after != before:
            self._write(after)

    def status(self) -> dict[str, Any]:
        from botcore_factory.fixture_parts import FixtureClock, FixtureProcesses

        return prune_lock_state(
            self._read(), FixtureProcesses(self.store), FixtureClock(self.store).now()
        )
