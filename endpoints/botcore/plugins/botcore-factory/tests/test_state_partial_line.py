"""A record line that a full disk cut short does not spoil the records after it."""

import multiprocessing
from pathlib import Path

import pytest
from botcore.commands.disk.lock import waited_lock

from botcore_factory.real_system import OsProcesses, SystemClock
from botcore_factory.state import StateError, StateStore

SPAWN = multiprocessing.get_context("spawn")
#: Generous: spawned interpreters start slowly on a loaded runner.
JOIN_SECONDS = 120


def _store(root: Path) -> StateStore:
    return StateStore(root / "state", OsProcesses(), SystemClock())


def _append(store: StateStore, name: str, number: int) -> None:
    if name == "log.jsonl":
        store.log({"n": number})
    else:
        store.append_record({"n": number})


def _numbers(store: StateStore, name: str) -> list[int]:
    records = store.read_log() if name == "log.jsonl" else store.read_records()
    return [record["n"] for record in records]


def append_worker(root: str, name: str, numbers: list[int], barrier) -> None:
    store = _store(Path(root))
    barrier.wait(JOIN_SECONDS)
    for number in numbers:
        _append(store, name, number)


def test_control_records_written_in_full_are_read(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.append_record({"n": 1})
    store.append_record({"n": 3})
    assert [record["n"] for record in store.read_records()] == [1, 3]


def test_a_partial_line_does_not_spoil_the_next_record(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.append_record({"n": 1})
    # What a disk that filled up part-way through the second record leaves behind.
    with store.records_path.open("a", encoding="utf-8") as handle:
        handle.write('{"n": 2, "ki')
    failed = ""
    try:
        store.append_record({"n": 3})
        store.append_record({"n": 4})
    except StateError as error:
        failed = str(error)
    assert failed == "", "the records file can no longer be used"
    assert [record["n"] for record in store.read_records()] == [1, 3, 4]


@pytest.mark.parametrize("name", ["log.jsonl", "records.jsonl"])
@pytest.mark.parametrize(
    ("last_line", "kept"),
    [
        pytest.param(b'{"n": 2, "ki', [1, 3], id="partial-line-is-cut"),
        pytest.param(b'{"n": 2, "text": "' + b"x" * 10_000, [1, 3], id="long-partial-line-is-cut"),
        pytest.param(b'{"n": 2, "text": "\xc3', [1, 3], id="partial-character-is-cut"),
        pytest.param(b'{"n": 2}', [1, 2, 3], id="whole-line-gets-its-newline"),
        pytest.param(
            b'{"n": 2, "text": "' + b"x" * 10_000 + b'"}',
            [1, 2, 3],
            id="long-whole-line-gets-its-newline",
        ),
    ],
)
def test_an_unended_last_line_is_mended_and_earlier_bytes_stay(
    tmp_path: Path, name: str, last_line: bytes, kept: list[int]
) -> None:
    store = _store(tmp_path)
    _append(store, name, 1)
    path = store.root / name
    whole = path.read_bytes()
    path.write_bytes(whole + last_line)
    _append(store, name, 3)
    assert path.read_bytes().startswith(whole)
    assert _numbers(store, name) == kept


def test_a_file_holding_only_a_partial_line_starts_again(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.root.mkdir()
    store.records_path.write_bytes(b'{"n": 1, "ki')
    store.append_record({"n": 2})
    assert _numbers(store, "records.jsonl") == [2]


@pytest.mark.parametrize("name", ["log.jsonl", "records.jsonl"])
def test_a_line_another_process_is_still_writing_is_not_cut(tmp_path: Path, name: str) -> None:
    store = _store(tmp_path)
    _append(store, name, 1)
    path = store.root / name
    barrier = SPAWN.Barrier(2)
    args = (str(tmp_path), name, [3], barrier)
    other = SPAWN.Process(target=append_worker, args=args, daemon=True)
    with waited_lock(store.root / "append.lock", 0) as held:
        assert held
        with path.open("ab", buffering=0) as handle:
            handle.write(b'{"n": 2, "ki')
            before = path.read_bytes()
            other.start()
            barrier.wait(JOIN_SECONDS)
            # The other process is about to append: give it time to get it wrong.
            other.join(0.5)
            assert path.read_bytes() == before
            handle.write(b'nd": "whole"}\n')
    other.join(JOIN_SECONDS)
    assert other.exitcode == 0
    assert _numbers(store, name) == [1, 2, 3]


@pytest.mark.parametrize("name", ["log.jsonl", "records.jsonl"])
def test_processes_appending_after_a_partial_line_lose_nothing(tmp_path: Path, name: str) -> None:
    store = _store(tmp_path)
    store.root.mkdir()
    (store.root / name).write_bytes(b'{"n": -1, "ki')
    batches = [list(range(start, start + 20)) for start in (0, 20, 40)]
    barrier = SPAWN.Barrier(len(batches))
    workers = [
        SPAWN.Process(target=append_worker, args=(str(tmp_path), name, batch, barrier), daemon=True)
        for batch in batches
    ]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(JOIN_SECONDS)
        assert worker.exitcode == 0
    assert sorted(_numbers(store, name)) == list(range(60))


def test_an_append_refuses_when_the_append_lock_stays_held(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "state", OsProcesses(), SystemClock(), lock_timeout=0.1)
    store.append_record({"n": 1})
    before = store.records_path.read_bytes()
    with waited_lock(store.root / "append.lock", 0) as held:
        assert held
        with pytest.raises(StateError, match=r"append\.lock") as refused:
            store.append_record({"n": 2})
    # StateLocked would tell the caller that nothing was done.
    assert type(refused.value) is StateError
    assert store.records_path.read_bytes() == before
