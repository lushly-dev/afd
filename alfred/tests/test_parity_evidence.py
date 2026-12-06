"""Capability evidence as a vector loader (#2904): only a test in the language, reading the file
from spec/vectors/."""

import pytest

from alfred.commands.parity import check_vectors
from alfred.commands.parity_vectors import _evidence_loads
from tests.test_parity import _gates_vector, _write_manifest, _write_vector_repo


@pytest.mark.parametrize(
    ("language", "relative", "source", "loads"),
    [
        # A test file named as the capability's evidence, reading the file by its path.
        (
            "typescript",
            "scripts/gates.test.mjs",
            "const c = json('spec/vectors/gates.json');\n",
            True,
        ),
        ("rust", "endpoints/host/tests/it/gates.rs", 'let f = spec("vectors/gates.json");\n', True),
        (
            "python",
            "python/tests/test_gates.py",
            'from pathlib import Path\nC = (Path(".") / "spec" / "vectors" / "gates.json").read_text()\n',
            True,
        ),
        (
            "rust",
            "endpoints/host/tests/gates.rs",
            'let p = concat!(env!("D"), "/spec/vectors/gates.json");\n'
            "let t = std::fs::read_to_string(p).unwrap();\n"
            "let v: Value = serde_json::from_str(&t).unwrap();\n",
            True,
        ),
        (
            "rust",
            "endpoints/host/tests/gates.rs",
            'let p = concat!(env!("D"), "/spec/vectors/gates.json");\n',
            False,
        ),
        # The path in a comment only.
        ("typescript", "scripts/gates.test.mjs", "// json('spec/vectors/gates.json');\n", False),
        # A source file is evidence of the capability, not a loader.
        ("rust", "endpoints/host/src/gates.rs", 'let f = spec("vectors/gates.json");\n', False),
        # The old path beside spec/vectors/.
        ("typescript", "scripts/gates.test.mjs", "const c = json('spec/gates.json');\n", False),
        (
            "python",
            "python/tests/test_gates.py",
            'from pathlib import Path\nC = (Path(".") / "spec" / "gates.json").read_text()\n',
            False,
        ),
        # The path in a test's title, not read.
        (
            "typescript",
            "scripts/gates.test.mjs",
            "it('spec/vectors/gates.json', () => {});\n",
            False,
        ),
        # Another language's test is not this language's loader.
        ("rust", "scripts/gates.test.mjs", "const c = json('spec/vectors/gates.json');\n", False),
    ],
)
def test_a_capabilitys_evidence_test_may_load_its_file(tmp_path, language, relative, source, loads):
    _write_vector_repo(tmp_path)
    _gates_vector(tmp_path)
    loader = tmp_path / relative
    loader.parent.mkdir(parents=True, exist_ok=True)
    loader.write_text(source, encoding="utf-8")
    _write_manifest(
        tmp_path,
        language,
        {"core.one": "yes", "gates.one": "yes", "gates.two": "yes"},
        evidence={"gates.one": [relative]},
    )

    report = check_vectors(tmp_path)

    assert report["uncovered"][language] == ([] if loads else ["gates.json"])


@pytest.mark.parametrize(
    ("relative", "is_test"),
    [
        ("endpoints/host/tests/it/gates.rs", True),
        ("scripts/gates.test.mjs", True),
        ("python/tests/test_gates.py", True),
        ("packages/cpp/src/gates_test.cpp", True),
        ("packages/rust/src/attestation.rs", False),
        ("packages/core/src/contest.ts", False),
    ],
)
def test_only_a_test_file_is_a_loader(relative, is_test):
    from alfred.commands.parity_vectors import _is_test_file

    assert _is_test_file(relative) is is_test


@pytest.mark.parametrize(
    "source",
    [
        "test.skip('spec/vectors/gates.json', () => {});\n",
        "it.each([1])('spec/vectors/gates.json', () => {});\n",
        "expect(p).toBe('spec/vectors/gates.json');\n",
        "assert.equal('spec/vectors/gates.json', p);\n",
    ],
)
def test_a_title_or_an_assertion_is_not_a_read(source):
    assert _evidence_loads("typescript", source, "scripts/gates.test.mjs", "gates.json") is False
