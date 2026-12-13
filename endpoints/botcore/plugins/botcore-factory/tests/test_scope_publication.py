"""Restore a pre-publication cell without rolling back every durable witness."""

import pytest
from test_scope_hold import BRANCH
from test_scope_hold import full as full

from botcore_factory import scope_hold
from botcore_factory.runtime import Refusal


def test_pending_snapshot_cannot_publish_twice(full):
    run, factory = full
    scope_hold.transition(factory, BRANCH, "proof-1", "chief", resume=False)
    pending = run.state()
    assert scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    with factory.store.update("restore earlier pending work") as state:
        state["cells"] = pending["cells"]
        state.pop("scopeFinalizations")
    with pytest.raises(Refusal):
        scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    assert len(run.state()["events"]) == 1
