"""An existing protected pull snapshot survives retries and eviction."""

import pytest
from retained_pending_helper import OTHER, PULL, SAVED, pending
from test_gateway_writers import REPO

from botcore_factory.gateway import service_merge as merge
from botcore_factory.gateway.service import Refusal


@pytest.mark.parametrize("action", ["replace", "finalize", "retry"])
def test_changed_pull_cannot_erase_saved_target(tmp_path, action, monkeypatch):
    entries = {f"{REPO}#35": SAVED}
    gw = pending(tmp_path, "pendingMerges", entries)
    with pytest.raises(Refusal, match="Retained work"):
        if action == "replace":
            merge._record_pending_merge(gw, REPO, PULL)
        elif action == "retry":
            monkeypatch.setattr(gw.github, "pull", lambda *args: dict(PULL, state="merged"))
            merge.pr_merge(gw, REPO, 35, OTHER, False)
        else:
            merge._finalize_merged_pull(gw, REPO, PULL)
    assert gw.state.get("pendingMerges") == entries


def test_capacity_eviction_skips_protected_snapshot(tmp_path, monkeypatch):
    monkeypatch.setattr(merge, "_MAX_PENDING_MERGES", 2)
    entries = {f"{REPO}#35": SAVED, f"{REPO}#36": dict(PULL, number=36)}
    gw = pending(tmp_path, "pendingMerges", entries)
    merge._record_pending_merge(gw, REPO, dict(PULL, number=37))
    assert set(gw.state.get("pendingMerges")) == {f"{REPO}#35", f"{REPO}#37"}
