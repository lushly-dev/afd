"""The exact finalization reply survives the loss of its original suppliers."""

import pytest
from test_scope_hold import BRANCH, hold
from test_scope_hold import full as full

from botcore_factory import scope_hold
from botcore_factory.runtime import Refusal


def test_acknowledgement_after_restart_needs_no_second_confirmation(full):
    run, factory = full
    hold(factory)
    restarted = run.factory()
    before = run.state()
    assert scope_hold.finalize(restarted, BRANCH, "proof-1", "chief") is False
    for args in (("proof-1", "wrong"), ("wrong", "chief")):
        with pytest.raises(Refusal):
            scope_hold.finalize(restarted, BRANCH, *args)
    assert run.state() == before
