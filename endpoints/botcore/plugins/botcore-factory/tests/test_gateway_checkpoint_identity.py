from copy import deepcopy
from dataclasses import replace

import pytest
from test_completed_scope_recovery import checkpoint as checkpoint
from test_gateway_recovery_checkpoint import evidence as evidence

from botcore_factory.gateway import recovery_checkpoint as cp


@pytest.mark.parametrize("change", ["run", "head"])
def test_recheck_current_identity_at_readback(evidence, change):
    state, read, pin, *_ = evidence
    fresh = read(pin.operation)
    lane = deepcopy(fresh.lane)
    if change == "run":
        lane["lane"]["runId"] = "run-27"
    else:
        lane["cells"][0]["head"] = "9" * 40
    observations = iter([fresh, replace(fresh, lane=lane)])
    assert not cp.ready(state, lambda _: next(observations), pin)
    assert cp.ready(state, read, pin)
