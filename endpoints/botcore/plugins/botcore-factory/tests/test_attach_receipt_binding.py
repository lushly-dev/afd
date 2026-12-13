"""Check the attachment journal at its trust and persistence boundaries."""

from copy import deepcopy

import pytest
from test_attach_receipt import CELL, LOCAL, recording
from test_attach_receipt import prepared as prepared
from test_state import store

from botcore_factory import attach_receipt as journal


def test_later_run_cannot_move_a_thread_to_another_registration(tmp_path, prepared):
    native = store(tmp_path)
    second = dict(CELL, branch="test/another", issues=[33])
    with native.update("another") as state:
        state["cells"].append(deepcopy(second))
    with pytest.raises(journal.Conflict):
        journal.retain(native, second, "environment-a", dict(LOCAL, childRunId="later"))


@pytest.mark.parametrize("damage", ["missing-pointer", "swapped-pair"])
def test_inconsistent_pair_is_never_rebound(tmp_path, prepared, damage):
    ticket, _ = prepared
    native = store(tmp_path)
    other = dict(CELL, branch="test/another", issues=[33])
    with native.update("another") as state:
        state["cells"].append(deepcopy(other))
    journal.retain(native, other, "environment-b", LOCAL)
    with native.update("damage") as state:
        first, second = state["cells"]
        if damage == "missing-pointer":
            del first["attachmentReceipt"]
        else:
            first["attachmentReceipt"] = second["attachmentReceipt"]
            entries = state["attachmentJournal"]
            other_key = next(k for k in entries if k != ticket.registration)
            entries[ticket.registration] = deepcopy(entries[other_key])
    with pytest.raises(journal.Conflict):
        journal.recall(native, CELL)
    with pytest.raises(journal.Conflict):
        journal.retain(native, CELL, "environment-a", LOCAL)


def test_lock_covers_read_and_effect(tmp_path, prepared):
    ticket, seen = prepared
    native = store(tmp_path)
    calls = []

    def read():
        assert native.lock_path.exists()
        calls.append("read")
        return seen

    def effect(current):
        assert native.lock_path.exists()
        return recording(tmp_path, calls)(current)

    assert journal.attach(native, CELL, ticket, read, effect)
    assert calls == ["read", "attach", "marker", "writer"]
