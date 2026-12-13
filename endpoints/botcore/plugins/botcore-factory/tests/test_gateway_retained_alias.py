"""Uncertain handoff identity and partial pull or drain evidence stay protected."""

import json

import pytest
from test_gateway_retained_scope import Authority
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO, code, fleet

from botcore_factory.gateway.retained_scope import KEY, prepare, require_pull
from botcore_factory.gateway.service import Refusal


@pytest.mark.parametrize("head", [HEAD.upper(), HEAD[:12], 123])
def test_inbox_alias(tmp_path, head):
    f = fleet(tmp_path)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    result = f.call(
        f.session,
        "ref-publish",
        ref="refs/factory/inbox/alias",
        files={"request.json": json.dumps(dict(branch=OTHER_BRANCH, head=head))},
        message="test",
    )
    assert code(result) == "SCOPE_PROTECTED"


def test_truncated_closes(tmp_path):
    state = fleet(tmp_path).gw.state
    prepare(state, Authority("writer-9"), "pause-1")
    with pytest.raises(Refusal):
        require_pull(
            state, REPO, dict(base="main", branch=OTHER_BRANCH, head="c" * 40, closesTruncated=True)
        )


@pytest.mark.parametrize(
    "key", ["ordinaryPending", "claimTransitions", "pendingMerges", "securityReviews", "pushedRefs"]
)
def test_malformed_pending_row_cannot_drain(tmp_path, key):
    state = fleet(tmp_path).gw.state
    state.put(key, {REPO + ":refs/heads/other": None})
    with pytest.raises(Refusal):
        prepare(state, Authority("writer-9"), "pause-1")
    assert state.get(KEY)["pause-1"]["drained"] is False
