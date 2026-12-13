"""A restored registration cannot attach over a missing protected cell."""

import pytest
from test_scope_hold import BRANCH, CELL, hold
from test_scope_hold import full as full

from botcore_factory import cells
from botcore_factory.runtime import Refusal


@pytest.mark.parametrize("mode", ["thread", "path", "branch", "issue", "unknown"])
def test_partial_restore_keeps_target_protection(full, mode, monkeypatch):
    run, factory = full
    hold(factory)
    with factory.store.update("restore without protected cell") as state:
        state["cells"] = [{"branch": "fix/new", "issues": [102], "state": "registered"}]
        if mode == "unknown":
            state["scopeTransitions"].clear()
    effects = []
    monkeypatch.setattr(cells.cell_env, "write_cell_marker", lambda *_: effects.append("marker"))
    monkeypatch.setattr(cells, "_issue_writer", lambda *_: effects.append("writer") or {})
    before = run.state()
    with pytest.raises(Refusal) as err:
        if mode in ("branch", "issue"):
            cells.register(
                factory,
                [101 if mode == "issue" else 103],
                BRANCH if mode == "branch" else "fix/newer",
                "sol/high",
                None,
            )
        else:
            cells.attach(
                factory,
                "fix/new",
                "worker" if mode == "thread" else "another",
                CELL["worktree"] if mode == "path" else None,
            )
    assert err.value.code == "SCOPE_PROTECTED"
    assert run.state() == before and not effects
    if mode != "unknown":
        assert cells.attach(factory, "fix/new", "independent", None)["state"] == "working"
