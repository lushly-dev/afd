"""cell-register takes back a stranded branch only through a PR the lane can update
(lushly-dev/afd#4003, its review): not a fork's, a person's, another base's, or one of two."""

from __future__ import annotations

import json

import pytest


def _stranded(run, number: int, *prs: tuple) -> None:
    """``prs`` (number, head branch, fields) would close ``number``."""
    data = run.world_data()
    issue = next(i for i in data["issues"] if i["number"] == number)
    issue["openPrs"] = [pr[0] for pr in prs]
    data["pullRequests"] = [
        *data.get("pullRequests", []),
        *({"number": pr[0], "branch": pr[1], "closes": [number], **pr[2]} for pr in prs),
    ]
    run.world_path.write_text(json.dumps(data), encoding="utf-8")


@pytest.mark.parametrize(
    "prs",
    [
        [(3686, "fleet/stranded", {"crossRepository": True})],
        [(3686, "fleet/stranded", {"byBot": False})],
        [(3686, "fleet/stranded", {"base": "release"})],
        [(3686, "fleet/stranded", {}), (3690, "fleet/stranded", {})],
    ],
    ids=["fork", "a-person-s-pr", "other-base", "two-prs-one-branch"],
)
async def test_a_pr_the_lane_cannot_update_still_holds_a_lapsed_claim(make_run, prs):
    run = make_run("backlog")  # #208's claim has lapsed.
    _stranded(run, 208, *prs)
    before = run.snapshot()
    result = await run.call("cell_register", branch="fleet/stranded", issues=[208], route="r")
    assert not result.success and result.error.code == "ALREADY_CLAIMED", result.error
    assert run.snapshot() == before
