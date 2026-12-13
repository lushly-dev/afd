from copy import deepcopy
from dataclasses import replace

import pytest
from test_completed_scope_recovery import checkpoint as checkpoint
from test_gateway_recovery_checkpoint import evidence as evidence

from botcore_factory.gateway import recovery_checkpoint as cp


@pytest.mark.parametrize("key", ["issues", "worktree", "writer", "thread"])
def test_require_exclusive_assignment(evidence, key):
    state, read, pin, *_ = evidence
    fresh = read(pin.operation)
    lane = deepcopy(fresh.lane)
    other = dict(branch="unrelated", issues=[92], worktree="elsewhere", writer="w2", thread="t2")
    lane["cells"].append(other)
    assert cp.ready(state, lambda _: replace(fresh, lane=lane), pin)
    other[key] = lane["cells"][0][key]
    assert not cp.ready(state, lambda _: replace(fresh, lane=lane), pin)
