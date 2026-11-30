"""spec/vectors/output-schema.json: the CommandResult envelope a command tool advertises as its
top-level ``outputSchema`` (``spec/command-metadata.md``, "Structured results")."""

import copy

import pytest

from afd.core.commands import command_result_output_schema
from tests.vector_support import cases, load

VECTORS = load("output-schema.json")


@pytest.mark.parametrize("case", cases(VECTORS["cases"]))
def test_the_envelope_matches_typescript(case):
    assert command_result_output_schema(copy.deepcopy(case["dataSchema"])) == case["outputSchema"]


def test_a_pointer_with_a_unicode_digit_is_not_followed():
    # Output schemas are not checked against the $ref subset; "²" is a digit to isdigit() only.
    schema = {"type": "object", "properties": {"p": {"$ref": "#/allOf/\u00b2"}}, "required": ["p"]}
    assert command_result_output_schema(schema)["properties"]["data"]["required"] == ["p"]
