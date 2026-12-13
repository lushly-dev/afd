"""Protect the previous push target before accepting a replacement."""

import pytest
from retained_pending_helper import OTHER, pending
from test_gateway_retained_scope import Authority
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO, fleet

from botcore_factory.gateway.retained_scope import prepare
from botcore_factory.gateway.service import Refusal


@pytest.mark.parametrize("source", ["pending", "current"])
def test_push_preserves_previous_target(tmp_path, source, monkeypatch):
    ref = "refs/heads/" + OTHER_BRANCH
    saved = {f"{REPO}:{ref}": {"pending": {"head": HEAD}}}
    if source == "pending":
        gw = pending(tmp_path, "pushedRefs", saved)
    else:
        gw = fleet(tmp_path).gw.gateway("lane")
        prepare(gw.state, Authority("writer-9"), "pause-1")
    monkeypatch.setattr(gw.github, "ref", lambda *args: HEAD if source == "current" else None)
    monkeypatch.setattr(type(gw), "upload_or_refuse", lambda *a: pytest.fail("unexpected upload"))
    with pytest.raises(Refusal, match="Retained work"):
        gw.branch_push(REPO, ref, OTHER, "synthetic")
    if source == "pending":
        assert gw.state.get("pushedRefs") == saved
