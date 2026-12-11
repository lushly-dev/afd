"""#4164: a base that cannot be fetched is a failed read, never outside work."""

from __future__ import annotations

import pytest
from test_commands import OWNER_AUTHOR, _base_files, _outside_issue, _trusting_example_owner

from botcore_factory import queue
from botcore_factory.runtime import Refusal


async def test_a_base_that_cannot_be_fetched_is_a_failed_read_not_outside_work(make_run, tmp_path):
    """An outage of origin refuses cell-register as READ_FAILED, and the lane's author check as
    GATE_CHECK_FAILED: never NOT_DISPATCHABLE, which would call the owner's own issue outside
    work and tell the cell to defer it to the owner (#4164)."""
    target = _trusting_example_owner(tmp_path)
    owned = {**_outside_issue(306, ["status:planned", "execution:bounded"]), "author": OWNER_AUTHOR}
    run = make_run(
        baseFiles=_base_files(target),
        issues=[owned],
        outcomes={"fetch": "fail: origin unreachable"},
    )
    result = await run.call(
        "cell_register", host=run.host(target=target), branch="fix/y", issues=[306], route="r"
    )
    assert result.error.code == "READ_FAILED", result.error
    assert "origin unreachable" in result.error.message

    factory = run.factory(target)
    trust = factory.base_trust()
    assert trust is not None and trust.transient
    with pytest.raises(Refusal) as refused:
        queue._check_outside_work(factory, "fix/y", {"issues": [306]}, [], trust)
    assert refused.value.code == "GATE_CHECK_FAILED"
    assert "origin unreachable" in refused.value.message
