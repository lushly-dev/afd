"""The language-neutral vectors in spec/vectors/journal-context-cap.json.

spec/vectors/generate-journal-context-cap.mjs pads each value to a set number of bytes from the
journal's 4096-byte cap, measured as UTF-8 canonical JSON with numbers as JavaScript writes them,
and records what TypeScript keeps (spec/journal.md, "Declared context fields";
spec/vectors/README.md).
"""

from __future__ import annotations

import json
from typing import Any

import pytest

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


def test_a_value_with_no_canonical_json_is_omitted_not_raised():
    # Only trusted code can set one; recording never fails the call (spec/journal.md, #1745).
    cyclic: dict[str, Any] = {}
    cyclic["self"] = cyclic
    context = CommandContext(
        extra={"cyclic": cyclic, "kept": {"b": 1, "a": 2}, "nan": [float("nan")]}
    )
    assert journal_context_fields(context, ["cyclic", "kept", "nan"]) == JournalContextFields(
        context={"kept": {"a": 2, "b": 1}}, context_omitted=["cyclic", "nan"]
    )
