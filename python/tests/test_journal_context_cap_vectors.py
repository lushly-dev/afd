"""The language-neutral vectors in spec/vectors/journal-context-cap.json.

spec/vectors/generate-journal-context-cap.mjs pads each value to a set number of bytes from the
journal's 4096-byte cap, measured as UTF-8 canonical JSON with numbers as JavaScript writes them,
and records what TypeScript keeps (spec/journal.md, "Declared context fields";
spec/vectors/README.md).
"""

from __future__ import annotations

import dataclasses
import json
from datetime import date
from enum import Enum
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, Field, field_serializer
from pydantic import dataclasses as pydantic_dataclasses

from afd.core.commands import CommandContext
from afd.core.journal import JournalContextFields, canonical_json
from afd.server import MAX_JOURNAL_CONTEXT_BYTES, journal_context_fields
from tests.vector_support import cases, load

VECTORS = load("journal-context-cap.json")
FIELD = VECTORS["field"]


def test_the_vectors_use_the_cap_the_journal_applies():
    assert VECTORS["maxBytes"] == MAX_JOURNAL_CONTEXT_BYTES


@pytest.mark.parametrize("case", cases(VECTORS["cases"]))
def test_the_cap_measures_and_keeps_as_typescript_does(case: dict[str, Any]):
    value = json.loads(case["json"])
    assert len(canonical_json(value).encode("utf-8")) == case["bytes"]

    journaled = journal_context_fields(CommandContext(extra={FIELD: value}), [FIELD])
    if case["expected"] == "kept":
        assert journaled == JournalContextFields(context={FIELD: value})
    else:
        assert journaled == JournalContextFields(context_omitted=[FIELD])


def test_non_json_values_are_omitted():
    class Unknown:
        pass

    class ModelWithUnknown(BaseModel):
        model_config = ConfigDict(arbitrary_types_allowed=True)
        value: Any

    @dataclasses.dataclass
    class DataclassWithSet:
        tags: set[str]

    cyclic: dict[str, Any] = {}
    cyclic["self"] = cyclic

    context = CommandContext(
        extra={
            "obj": Unknown(),
            "nested_obj": {"inner": Unknown()},
            "set_val": {1, 2},
            "frozenset_val": frozenset({"a", "b"}),
            "bytes_val": b"raw",
            "bytearray_val": bytearray(b"raw"),
            "memoryview_val": memoryview(b"raw"),
            "nan_val": [float("nan")],
            "inf_val": float("inf"),
            "cyclic": cyclic,
            "non_str_key": {1: "a"},
            "model_with_unknown": ModelWithUnknown(value=Unknown()),
            "dataclass_with_set": DataclassWithSet(tags={"a"}),
            "cls": Unknown,
            "kept": {"b": 1, "a": 2},
        }
    )
    names = list(context.extra.keys())
    journaled = journal_context_fields(context, names)
    assert journaled == JournalContextFields(
        context={"kept": {"a": 2, "b": 1}},
        context_omitted=sorted(name for name in names if name != "kept"),
    )


def test_validated_pydantic_models_and_dataclasses_are_kept():
    class Color(Enum):
        RED = "red"

    class Env(str, Enum):  # noqa: UP042 — exercises Python 3.11+ str(Env.PROD) == "Env.PROD"
        PROD = "prod"

    class Scope(BaseModel):
        project_id: str = Field(alias="projectId")
        color: Color
        env: Env
        note: str | None = None

    @dataclasses.dataclass
    class LocalScope:
        workspace: str
        count: int

    @pydantic_dataclasses.dataclass
    class AliasedDataclass:
        tenant_id: str = Field(alias="tenantId")

    shared = {"k": 1}
    context = CommandContext(
        extra={
            "model": Scope(projectId="p-1", color=Color.RED, env=Env.PROD),
            "dc": LocalScope(workspace="w-1", count=2),
            "pdc": AliasedDataclass(tenantId="t-1"),
            "shared": {"b": shared, "a": shared},
        }
    )
    journaled = journal_context_fields(context, ["model", "dc", "pdc", "shared"])
    assert journaled == JournalContextFields(
        context={
            "dc": {"count": 2, "workspace": "w-1"},
            "model": {"color": "red", "env": "prod", "note": None, "projectId": "p-1"},
            "pdc": {"tenantId": "t-1"},
            "shared": {"a": {"k": 1}, "b": {"k": 1}},
        }
    )


def test_json_mode_model_serializers_and_dates_are_kept():
    class Masked(BaseModel):
        created_on: date
        label: str

        @field_serializer("label", when_used="json")
        def _mask_label(self, _value: str) -> str:
            return "public-label"

    @dataclasses.dataclass
    class DatedScope:
        workspace: str
        created_on: date

    @pydantic_dataclasses.dataclass
    class DatedAliased:
        created_on: date
        tenant_id: str = Field(alias="tenantId")

    context = CommandContext(
        extra={
            "masked": Masked(created_on=date(2026, 11, 28), label="internal-label"),
            "dc": DatedScope(workspace="w-1", created_on=date(2026, 11, 28)),
            "pdc": DatedAliased(created_on=date(2026, 11, 28), tenantId="t-1"),
        }
    )
    journaled = journal_context_fields(context, ["masked", "dc", "pdc"])
    assert journaled == JournalContextFields(
        context={
            "dc": {"created_on": "2026-11-28", "workspace": "w-1"},
            "masked": {"created_on": "2026-11-28", "label": "public-label"},
            "pdc": {"created_on": "2026-11-28", "tenantId": "t-1"},
        }
    )


def test_computed_field_returning_set_or_bytes_is_omitted():
    from pydantic import computed_field

    class ComputedSet(BaseModel):
        name: str

        @computed_field  # type: ignore[prop-decorator]
        @property
        def tags(self) -> set[str]:
            return {"a", "b"}

    class ComputedBytes(BaseModel):
        name: str

        @computed_field  # type: ignore[prop-decorator]
        @property
        def raw(self) -> bytes:
            return b"raw"

    context = CommandContext(
        extra={
            "c_bytes": ComputedBytes(name="x"),
            "c_set": ComputedSet(name="x"),
            "kept": {"ok": True},
        }
    )
    assert journal_context_fields(context, ["c_bytes", "c_set", "kept"]) == JournalContextFields(
        context={"kept": {"ok": True}},
        context_omitted=["c_bytes", "c_set"],
    )
