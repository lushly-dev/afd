"""Read the release inventory fields used by Alfred's host."""

import json
from pathlib import Path
from typing import Any


def release_units(root: Path) -> list[dict[str, Any]]:
    inventory = root / "scripts/release/inventory.json"
    if not inventory.is_file():
        return []
    try:
        document = json.loads(inventory.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise ValueError(f"Invalid inventory.json: {exc}") from exc
    if not isinstance(document, dict) or not isinstance(document.get("units"), list):
        raise ValueError("Expected a units list in inventory.json")
    units = document["units"]
    for unit in units:
        if not isinstance(unit, dict) or not isinstance(unit.get("id"), str):
            raise ValueError("Expected a unit with a string id in inventory.json")
        distributions = unit.get("distributions", [])
        if not isinstance(distributions, list):
            raise ValueError("Expected a distributions list in inventory.json")
        for dist in distributions:
            if not isinstance(dist, dict) or not all(
                isinstance(dist.get(key), str) for key in ("name", "manifest")
            ):
                raise ValueError(
                    "Expected distribution name and manifest strings in inventory.json"
                )
    return units
