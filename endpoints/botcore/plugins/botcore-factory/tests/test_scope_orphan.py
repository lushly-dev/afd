"""Losing a held cell cannot erase its execution or host occupancy."""

import pytest
from test_scope_hold import BRANCH, views
from test_scope_hold import full as full

from botcore_factory import cells, machines, scope_hold
from botcore_factory.runtime import Refusal


@pytest.mark.parametrize("finalized", [False, True])
def test_missing_cell_with_an_outstanding_hold(full, finalized):
    run, factory = full
    scope_hold.transition(factory, BRANCH, "proof-1", "chief", resume=False)
    if finalized:
        scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    with factory.store.update("older cells") as state:
        state["cells"].clear()
    reopened = run.factory()
    assert not any(v["canStartCell"] for v in views(reopened))
    assert "1 cells active" in machines._busy(reopened, run.state())
    with pytest.raises(Refusal) as e:
        cells.register(reopened, [102], "fix/second", "sol/high", "other-owner")
    assert e.value.code == "CELLS_FULL"
