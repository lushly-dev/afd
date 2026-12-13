"""Exercise the reservation release command with a retained secondary member."""

import pytest
from test_gateway_reservations import REPO, Harness, code
from test_gateway_retained_scope import Authority

from botcore_factory.gateway.retained_scope import prepare


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_retained_secondary_member_prevents_release(tmp_path, scope):
    h = Harness(tmp_path, issues=[Harness._open_issue(n) for n in (4128, 4129)])
    args = dict(number=4128, scope=scope, revision="rev-1", membership="4128,4129")
    receipt = h.call(h.foreman_a, "issue-reserve", **args)["data"]["receipt"]
    authority = Authority("writer-9")
    authority.hold["repo"] = REPO
    authority.binding["issues"] = [4129]
    prepare(h.state, authority, "pause-1")
    h.restart()
    before = h.state.path.read_bytes()
    reply = h.call(
        h.foreman_a, "issue-reservation-release", number=4128, generation=receipt["generation"]
    )
    assert code(reply) == "SCOPE_PROTECTED"
    assert h.state.path.read_bytes() == before
