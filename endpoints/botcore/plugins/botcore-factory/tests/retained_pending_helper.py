"""Reopening prior gateway effects must preserve the original target evidence."""

import pytest
from test_gateway_retained_scope import Authority
from test_gateway_writers import OTHER_BRANCH, REPO, fleet

from botcore_factory.gateway.retained_scope import KEY, prepare
from botcore_factory.gateway.service import Refusal

OTHER = "e" * 40
PULL = dict(repo=REPO, number=35, head=OTHER, branch=OTHER_BRANCH, base="main", closes=[])
SAVED = dict(PULL, closes=[11])


def pending(tmp_path, table, entries):
    state = fleet(tmp_path).gw.state
    state.put(table, entries)
    with pytest.raises(Refusal, match="Retained work"):
        prepare(state, Authority("writer-9"), "pause-1")
    restarted = fleet(tmp_path).gw.gateway("lane")
    assert restarted.state.get(KEY)["pause-1"]["drained"] is False
    return restarted
