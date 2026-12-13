"""A bad clock record must be refused even when the damaged row and pin agree."""

import pytest
from test_scope_hold import BRANCH
from test_scope_hold import full as full

from botcore_factory import scope_hold
from botcore_factory.runtime import Refusal


def test_bad_timestamp_is_a_protected_refusal(full):
    run, factory = full
    scope_hold.transition(factory, BRANCH, "proof-1", "chief", resume=False)
    with factory.store.update("corrupt hold time") as state:
        row = state["scopeTransitions"]["proof-1"]
        row["at"] = "not-a-time"
        state["cells"][0]["scopeHold"] = row
        pin = state["scopePins"]["proof-1"]
        pin["target"] = scope_hold.target(row, pin["incarnation"], pin["revision"])
    before = run.state()
    with pytest.raises(Refusal) as error:
        scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    assert error.value.code == "SCOPE_PROTECTED"
    assert run.state() == before
