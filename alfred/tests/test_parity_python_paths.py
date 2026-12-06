"""A Python evidence test reads a vector file only by a path whose every part after its root is a
literal (#2904): a part that is a variable opens some other file."""

import pytest

from alfred.commands.parity_vectors import _python_reads_vector_path


@pytest.mark.parametrize(
    ("source", "reads"),
    [
        ('C = (ROOT / "spec" / "vectors" / "gates.json").read_text()\n', True),
        ('P = ROOT / "spec" / "vectors" / "gates.json"\nC = P.read_text()\n', True),
        ('C = (ROOT / "vectors" / sub / "gates.json").read_text()\n', False),
        ('C = (ROOT / sub / "vectors" / "gates.json").read_text()\n', False),
        ('C = (ROOT / "spec" / "gates.json").read_text()\n', False),
    ],
)
def test_only_a_literal_path_to_the_file_is_a_read(source, reads):
    assert _python_reads_vector_path(source, "gates.json") is reads
