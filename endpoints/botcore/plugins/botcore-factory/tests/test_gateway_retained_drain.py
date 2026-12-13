"""Require complete targets before confirming drainage."""

from copy import deepcopy

import pytest
from retained_pending_helper import PULL, pending
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO


@pytest.mark.parametrize(
    ("table", "row"),
    [
        ("ordinaryPending", dict(repo=REPO, numbers=[44])),
        ("pendingMerges", dict(PULL, head=HEAD.upper())),
        ("pendingMerges", dict(PULL, head="")),
        ("pendingMerges", dict(PULL, branch=None)),
        ("securityReviews", dict(repo=REPO, head=HEAD.upper(), branch=OTHER_BRANCH, pending=True)),
        ("pushedRefs", {"pending": {"head": HEAD.upper()}}),
    ],
)
def test_drain_needs_complete_independent_targets(tmp_path, table, row):
    pending(tmp_path, table, {f"{REPO}:refs/heads/{OTHER_BRANCH}": deepcopy(row)})
