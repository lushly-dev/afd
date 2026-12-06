"""What the vector gate reports when an input is missing (#2904): a capability manifest, or
every vector file."""

from alfred.commands.parity import check_vectors
from tests.test_parity import _write_vector_repo


def test_a_missing_manifest_is_a_gap_not_an_empty_claim(tmp_path):
    _write_vector_repo(tmp_path)
    (tmp_path / "spec" / "capabilities" / "rust.json").unlink()
    (tmp_path / "spec" / "capabilities" / "cpp.json").write_text("{not json", encoding="utf-8")

    report = check_vectors(tmp_path)

    assert report["missing_manifests"] == ["rust", "cpp"]
    assert report["gaps"] == 2


def test_a_registry_with_no_vector_files_is_a_gap(tmp_path):
    _write_vector_repo(tmp_path, fixtures=())

    report = check_vectors(tmp_path)

    assert report["no_vectors"] is True
    assert report["gaps"] == 1
