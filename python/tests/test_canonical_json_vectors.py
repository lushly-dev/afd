"""The language-neutral vectors in spec/vectors/canonical-json.json.

The approval canonical JSON (spec/approvals.md, "Approvals", rule 3), as ``afd.core._canonical_json``
writes it: the JSON inputs every language encodes, and the host values Python can build. Kinds
Python has no form of are listed in the file's ``unrepresentable.python`` and skipped.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd.core._canonical_json import canonical_json

VECTORS = json.loads(
    (Path(__file__).resolve().parents[2] / "spec" / "vectors" / "canonical-json.json").read_text(
        encoding="utf-8"
    )
)

UNREPRESENTABLE = {
    "date",
    "toJSON",
    "keyedToJSON",
    "sparseArray",
    "undefined",
    "bigint",
    "nullPrototype",
}


class _Point:
    def __init__(self) -> None:
        self.x = 1


def _build(value: Any, shared: dict[str, Any]) -> Any:
    if isinstance(value, list):
        return [_build(item, shared) for item in value]
    if not isinstance(value, dict):
        return value
    kind = value.get("$host")
    if kind is None:
        return {key: _build(item, shared) for key, item in value.items()}
    if kind == "integer":
        return int(value["decimal"])
    if kind == "nonFinite":
        return float(value["value"].lower().replace("infinity", "inf"))
    if kind == "cycle":
        cyclic: dict[str, Any] = {}
        cyclic["self"] = cyclic
        return cyclic
    if kind == "shared":
        if value["id"] not in shared:
            shared[value["id"]] = _build(value["value"], shared)
        return shared[value["id"]]
    if kind == "instance":
        return _Point()
    raise AssertionError(f"unknown host kind {kind}")


def _kinds(value: Any) -> set[str]:
    if isinstance(value, list):
        return set().union(*(_kinds(item) for item in value)) if value else set()
    if isinstance(value, dict):
        found = {value["$host"]} if "$host" in value else set()
        return found.union(*(_kinds(item) for item in value.values()))
    return set()


def test_unrepresentable_kinds_match_python() -> None:
    assert set(VECTORS["unrepresentable"]["python"]) == UNREPRESENTABLE
    assert set(VECTORS["hostKinds"]) >= UNREPRESENTABLE


@pytest.mark.parametrize("case", VECTORS["encodes"], ids=lambda case: case["name"])
def test_encodes(case: dict[str, Any]) -> None:
    assert canonical_json(case["input"]) == case["canonical"]


@pytest.mark.parametrize("case", VECTORS["hostValues"], ids=lambda case: case["name"])
def test_host_values(case: dict[str, Any]) -> None:
    missing = _kinds(case["input"]) & UNREPRESENTABLE
    if missing:
        pytest.skip(VECTORS["unrepresentable"]["python"][sorted(missing)[0]])
    value = _build(case["input"], {})
    if case.get("refused"):
        with pytest.raises(TypeError):
            canonical_json(value)
    else:
        assert canonical_json(value) == case["canonical"]
