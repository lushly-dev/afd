"""Vector loader and profile capability-fallback tests for ``check_vectors`` (#2904, #6791)."""

import pytest

from alfred.commands.parity import check_vectors
from tests.test_parity import (
    _VECTOR_TEST_FILES,
    _add_vector,
    _registry,
    _write_manifest,
    _write_registry,
    _write_vector_repo,
)


def test_typescript_load_vectors_for_counts_as_a_loader(tmp_path):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES["typescript"]
    suite.write_text(
        suite.read_text(encoding="utf-8")
        + "import { loadVectorsFor } from '../test-support/vectors.js';\n"
        + "const core = loadVectorsFor('new-vector');\n",
        encoding="utf-8",
    )

    report = check_vectors(tmp_path)

    assert report["uncovered"]["typescript"] == []


@pytest.mark.parametrize(
    "entry",
    [
        {"path": "spec/vectors/gates.json", "capabilities": []},
        {"path": "spec/vectors/gates.json"},
        {"path": "spec/vectors/gates.json", "capabilities": None},
    ],
)
def test_profile_vector_object_with_empty_or_missing_capabilities_is_required(tmp_path, entry):
    _write_vector_repo(tmp_path)
    (tmp_path / "spec" / "vectors" / "gates.json").write_text("{}", encoding="utf-8")
    registry = _registry(tmp_path)
    registry["profiles"][0]["vectors"].append(entry)
    _write_registry(tmp_path, registry)
    _write_manifest(tmp_path, "rust", {"core.one": "yes", "gates.one": "yes", "gates.two": "na"})
    _write_manifest(tmp_path, "cpp", {"core.one": "yes", "gates.one": "yes", "gates.two": "yes"})

    report = check_vectors(tmp_path)

    assert "gates.json" in report["required"]["rust"]
    assert "gates.json" in report["required"]["cpp"]
    assert report["uncovered"]["rust"] == ["gates.json"]
    assert report["uncovered"]["cpp"] == ["gates.json"]
    assert report["gaps"] == 2


@pytest.mark.parametrize(
    "entry",
    [
        {"path": "spec/vectors/gates.json", "capabilities": []},
        {"path": "spec/vectors/gates.json"},
    ],
)
def test_profile_vector_object_with_empty_or_missing_capabilities_falls_back_to_profile_evidence(
    tmp_path, entry
):
    _write_vector_repo(tmp_path)
    (tmp_path / "spec" / "vectors" / "gates.json").write_text("{}", encoding="utf-8")
    registry = _registry(tmp_path)
    registry["profiles"][0]["vectors"].append(entry)
    _write_registry(tmp_path, registry)

    evidence_rel = "endpoints/host/tests/it/gates.rs"
    loader = tmp_path / evidence_rel
    loader.parent.mkdir(parents=True, exist_ok=True)
    loader.write_text('let f = spec("vectors/gates.json");\n', encoding="utf-8")
    _write_manifest(
        tmp_path,
        "rust",
        {"core.one": "yes", "gates.one": "yes", "gates.two": "na"},
        evidence={"gates.one": [evidence_rel]},
    )

    report = check_vectors(tmp_path)

    assert "gates.json" in report["required"]["rust"]
    assert report["uncovered"]["rust"] == []
    assert report["gaps"] == 0
