"""Losing a binding cannot make an already attached thread available again."""

from copy import deepcopy

import pytest
from test_attach_receipt import CELL, LOCAL, recording
from test_attach_receipt import prepared as prepared
from test_state import store

from botcore_factory import attach_receipt as journal


@pytest.mark.parametrize("damage", ["missing", "changed", "pointer"])
def test_orphaned_pointer_prevents_thread_reuse(tmp_path, prepared, damage):
    ticket, seen = prepared
    native = store(tmp_path)
    calls = []
    journal.attach(native, CELL, ticket, lambda: seen, recording(tmp_path, calls))
    second = dict(CELL, branch="another", issues=[22])
    with native.update("simulate partial loss") as state:
        state["cells"].append(deepcopy(second))
        entries = state["attachmentJournal"]
        if damage == "missing":
            del entries[ticket.registration]
        elif damage == "pointer":
            del state["cells"][0]["attachmentReceipt"]
        else:
            entries[ticket.registration]["launch"]["thread"] = "swapped"
    reopened = store(tmp_path)
    before = reopened.read()
    with pytest.raises(journal.Conflict):
        journal.retain(reopened, second, "environment-a", LOCAL)
    assert reopened.read() == before
    assert calls == ["attach", "marker", "writer"]
