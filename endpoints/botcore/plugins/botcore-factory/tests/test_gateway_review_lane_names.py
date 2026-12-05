"""A review lane's name is compared as scripts/review-record.mjs compares it (factory gateway G2).

The script trims with JavaScript's ``trim()``, which removes U+FEFF and the line separators that
Python's ``str.strip()`` keeps, so a name the script reads as ``self`` must not count here as an
independent lane.
"""

from __future__ import annotations

import pytest
from test_gateway_routes import REPO
from test_gateway_routes import run as run  # noqa: F401  (the gateway fixture)

SELF = {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"}
HEAD = "a" * 40


@pytest.mark.parametrize("name", ["\ufeffself", "self\u2028\ufeff", "\ufeff Self-Review\u3000"])
def test_a_self_review_with_a_javascript_trimmed_name_does_not_pass_alone(run, name):
    gateway = run()
    lanes = [dict(SELF, lane=name)]
    result = gateway("cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes)
    assert result.error.code == "REVIEW_NOT_INDEPENDENT"


def test_a_lane_name_is_trimmed_as_the_review_script_trims_it():
    from botcore_factory.gateway.reviews import lane_refusal

    assert lane_refusal([dict(SELF, lane="\ufeffself")]) == "only a self-review is recorded"
    assert lane_refusal([dict(SELF, lane="\ufeff")]) == "a review lane has no name"
    independent = dict(SELF, lane="general")
    repeated = [independent, dict(independent, lane="\ufeffGeneral")]
    assert lane_refusal(repeated) == "a review lane appears more than once"


@pytest.mark.parametrize("name", ["\ufeff", "\u2028", "\ufeff\u3000"])
def test_a_lane_blank_once_trimmed_has_no_name(run, name):
    gateway = run()
    lanes = [dict(SELF, lane=name), dict(SELF, lane="general")]
    result = gateway("cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes)
    assert result.error.code == "VALIDATION_ERROR"
