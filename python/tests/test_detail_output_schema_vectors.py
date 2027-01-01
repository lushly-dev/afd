"""Shared afd-detail response sizes and omission notes."""

from afd import success
from afd.core.commands import CommandDefinition
from afd.server.lazy_tools import execute_detail
from tests.vector_support import load


def test_detail_output_schema_vectors():
    vectors = load("detail-output-schema.json")
    schemas = {
        name: {"type": "string", "description": "é" + "x" * (size - 36)} if size else None
        for name, size in vectors["schemas"].items()
    }
    commands = [
        CommandDefinition(name=name, description="Test", handler=success, returns=schema)
        for name, schema in schemas.items()
    ]
    for row in vectors["cases"]:
        result = execute_detail(commands, set(schemas), row["input"])
        if "error" in row:
            assert not result.success and result.error.code == row["error"]
            assert result.error.suggestion
            continue
        assert result.success
        for entry, want in zip(result.data, row["expected"], strict=True):
            name = entry["name"]
            assert ("outputSchema" in entry) == (want == "full")
            if want == "full":
                assert entry["outputSchema"] == schemas[name]
            if want in ("full", "absent"):
                assert "outputSchemaOmitted" not in entry
            else:
                assert entry["outputSchemaOmitted"] == {
                    "bytes": vectors["schemas"][name],
                    "reason": want,
                    "suggestion": f'afd-detail {{"command":"{name}","includeOutputSchema":true}}',
                }
        if "underBytes" in row:
            assert len(result.model_dump_json().encode()) < row["underBytes"]
