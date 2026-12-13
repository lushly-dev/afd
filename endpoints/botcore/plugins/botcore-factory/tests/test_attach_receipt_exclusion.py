"""A single trusted launch cannot serve two otherwise valid registrations."""

from copy import deepcopy

import pytest
from test_attach_receipt import CELL, LOCAL, REMOTE, recording
from test_attach_receipt import prepared as prepared
from test_state import store

from botcore_factory import attach_receipt as journal


@pytest.mark.parametrize("pending", [False, True])
def test_original_launch_is_exclusive_across_registrations(tmp_path, prepared, pending):
    ticket, seen = prepared
    native = store(tmp_path)
    calls = []
    if pending:
        with pytest.raises(InterruptedError):
            journal.attach(native, CELL, ticket, lambda: seen, recording(tmp_path, calls, "writer"))
    else:
        journal.attach(native, CELL, ticket, lambda: seen, recording(tmp_path, calls))
    other = dict(CELL, branch="test/second", issues=[42])
    with native.update("independent registration") as state:
        state["cells"].append(deepcopy(other))
    before = native.read()
    for receipt in (LOCAL, REMOTE):
        with pytest.raises(journal.Conflict):
            journal.retain(store(tmp_path), other, "environment-a", receipt)
    assert native.read() == before
    assert calls == ["attach", "marker", "writer"]
    assert journal.retain(
        native, other, "environment-a", dict(LOCAL, childThreadId="distinct-child")
    )
