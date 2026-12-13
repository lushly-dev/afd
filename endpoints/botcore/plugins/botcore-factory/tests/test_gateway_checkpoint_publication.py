from copy import deepcopy
from dataclasses import replace

from test_completed_scope_recovery import checkpoint as checkpoint
from test_gateway_recovery_checkpoint import evidence as evidence

from botcore_factory.gateway import recovery_checkpoint as cp


def test_event_without_publication_does_not_prove_readiness(evidence):
    state, read, pin, *_ = evidence
    fresh = read(pin.operation)
    lane = deepcopy(fresh.lane)
    target = lane["scopePins"][pin.operation]["target"]
    lane["events"].append(dict(type="queue-room", scopeTarget=target))
    assert not cp.ready(state, lambda _: replace(fresh, lane=lane), pin)
    lane["scopePins"][pin.operation]["published"] = target
    lane["cells"][0]["scopeRelease"] = target
    lane["scopeFinalizations"] = {pin.operation: target}
    assert cp.ready(state, lambda _: replace(fresh, lane=lane), pin)
