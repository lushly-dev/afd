"""TypeScript's shared loaders as vector loaders (#2904): loadVectorsFor counts like loadVectors."""

from alfred.commands.parity import check_vectors
from tests.test_parity import _VECTOR_TEST_FILES, _add_vector, _write_vector_repo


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
