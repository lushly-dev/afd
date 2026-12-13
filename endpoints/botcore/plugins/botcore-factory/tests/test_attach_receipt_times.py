"""Check the attachment journal at its trust and persistence boundaries."""

from copy import deepcopy
from dataclasses import replace

import pytest
from test_attach_receipt import CELL, LOCAL, recording
from test_attach_receipt import prepared as prepared
from test_state import store

from botcore_factory import attach_receipt as journal


def test_invalid_operation_refused_before_observation(tmp_path):
    native = store(tmp_path)
    with native.update("registration") as state:
        state["cells"].append(deepcopy(CELL))
    journal.retain(native, CELL, "environment-a", LOCAL)
    with pytest.raises(journal.Conflict):
        journal.prepare(native, CELL, "  ", lambda: pytest.fail("unexpected read"))


@pytest.mark.parametrize("value", ["invalid", "2030-01-03T01:00:00"])
def test_registration_needs_an_unambiguous_time(tmp_path, value):
    native = store(tmp_path)
    invalid = dict(CELL, leaseUntil=value)
    with native.update("registration") as state:
        state["cells"].append(deepcopy(invalid))
    with pytest.raises(journal.Conflict):
        journal.retain(native, invalid, "environment-a", LOCAL)


def test_naive_read_refused_without_effect(tmp_path, prepared):
    ticket, seen = prepared
    bad = replace(seen, observed=seen.observed.replace(tzinfo=None))
    calls = []
    with pytest.raises(journal.Conflict):
        journal.attach(store(tmp_path), CELL, ticket, lambda: bad, recording(tmp_path, calls))
    assert not calls
