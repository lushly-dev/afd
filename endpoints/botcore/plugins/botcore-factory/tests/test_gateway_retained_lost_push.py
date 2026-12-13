"""Both ends of an unconfirmed update remain protected across restart."""

import pytest
from test_gateway_retained_scope import Authority
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO, fleet

from botcore_factory.gateway import service_refs
from botcore_factory.gateway.retained_scope import prepare
from botcore_factory.gateway.service import Refusal

TIP = "e" * 40
REF = "refs/heads/" + OTHER_BRANCH


@pytest.mark.parametrize("previous", [HEAD, HEAD.upper(), ""])
def test_original_push_cannot_be_forgotten(tmp_path, previous):
    f = fleet(tmp_path)
    record = {"pending": {"head": TIP, "previous": previous}}
    f.gw.state.put("pushedRefs", {f"{REPO}:{REF}": record})
    with pytest.raises(Refusal, match="Retained work"):
        prepare(f.gw.state, Authority("writer-9"), "pause-1")


def test_replay_checks_original_even_when_live_tip_has_advanced(tmp_path, monkeypatch):
    f = fleet(tmp_path)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    gw = fleet(tmp_path).gw.gateway("lane")
    monkeypatch.setattr(gw.github, "ref", lambda *_: TIP)
    with pytest.raises(Refusal, match="Retained work"):
        service_refs.check_retained_push(
            gw, REPO, REF, TIP, {"pending": {"head": TIP, "previous": HEAD}}
        )
    service_refs.check_retained_push(
        gw, REPO, REF, TIP, {"pending": {"head": TIP, "previous": None}}
    )
