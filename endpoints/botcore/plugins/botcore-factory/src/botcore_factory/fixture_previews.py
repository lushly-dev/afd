"""The fixture world's answers to ``screens`` and ``preview:before``/``preview:after`` runs,
from ``outcomes.screens`` and ``outcomes.preview``. Split from ``fixture_parts`` by size."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from botcore_factory.world import Completed, WorldError

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld


def _outcomes_dict(store: FixtureWorld) -> dict[str, object]:
    raw = store.data.get("outcomes")
    return raw if isinstance(raw, dict) else {}


def screens_run(store: FixtureWorld, args: tuple[str, ...]) -> Completed:
    """Answer a ``screens`` run in a fixture world from ``outcomes.screens``."""
    outcome = _outcomes_dict(store).get("screens", "ok")
    if isinstance(outcome, str):
        if outcome.startswith("error"):
            raise WorldError(outcome.removeprefix("error").lstrip(": ") or "screens error")
        if outcome.startswith("fail"):
            return Completed(args, 1, "", outcome.removeprefix("fail").lstrip(": ") or "failed")
        if outcome == "bad-json":
            return Completed(args, 0, "not json", "")
    out_dir = args[args.index("--out") + 1] if "--out" in args[:-1] else ""
    if isinstance(outcome, list):
        pairs = outcome
    else:
        prefix = out_dir.rstrip("/\\") + "/" if out_dir else ""
        pairs = [
            {
                "story": "home",
                "width": width,
                "before": f"{prefix}home-{width}-before.png",
                "after": f"{prefix}home-{width}-after.png",
            }
            for width in ("desktop", "phone")
        ]
    return Completed(args, 0, json.dumps({"pairs": pairs}), "")


def preview_run(store: FixtureWorld, args: tuple[str, ...], side: str) -> Completed:
    """Answer a ``preview:before`` or ``preview:after`` run in a fixture world."""
    outcome = _outcomes_dict(store).get("preview", "ok")
    if isinstance(outcome, str) and outcome.startswith("fail"):
        return Completed(args, 1, "", outcome.removeprefix("fail").lstrip(": ") or "preview failed")
    port = 4101 if side == "before" else 4102
    return Completed(args, 0, json.dumps({"url": f"http://localhost:{port}", "pid": 0}), "")
