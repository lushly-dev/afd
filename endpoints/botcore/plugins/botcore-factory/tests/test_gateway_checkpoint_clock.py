from dataclasses import replace

from test_completed_scope_recovery import checkpoint as checkpoint
from test_gateway_recovery_checkpoint import evidence as evidence

from botcore_factory.gateway import recovery_checkpoint as cp


def test_invalid_expiry_is_never_an_epoch_deadline(evidence):
    state, read, pin, record, data, *_ = evidence
    old = replace(read(pin.operation), now="1969-12-31T23:59:59Z", valid_until="invalid")
    assert not cp.stage(state, lambda _: old, pin, record, data)
