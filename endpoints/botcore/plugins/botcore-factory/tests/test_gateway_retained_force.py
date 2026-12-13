"""An owner release must check the selected claim, not just the request."""

from gateway_test_helper import FakeGatewayHarness
from test_gateway_retained_scope import Authority
from test_gateway_writers import BRANCH, OTHER_BRANCH, REPO, code

from botcore_factory.gateway.retained_scope import prepare


def test_forced_release_cannot_replace_the_retained_maker(tmp_path):
    h = FakeGatewayHarness(
        tmp_path / "gw",
        repo=REPO,
        fixture={"issues": [{"number": 14, "title": "Additional", "state": "open", "labels": []}]},
    )
    holder = dict(branch=BRANCH, machine="desk-a")
    assert h.call("lane", "issue-claim", dict(repo=REPO, numbers=[14], holder=holder))["success"]
    prepare(h.state, Authority("writer-9"), "pause-1")
    gw = h.gateway("owner")
    before = list(gw.github.comments(REPO, 14))
    result = h.call(
        "owner",
        "issue-release",
        dict(
            repo=REPO,
            number=14,
            holder=dict(branch=OTHER_BRANCH, machine="other"),
            reason="cleanup",
            force=True,
        ),
    )
    assert code(result) == "SCOPE_PROTECTED"
    assert gw.github.comments(REPO, 14) == before
