"""Consuming change fragments keeps the entries already under [Unreleased]."""

from __future__ import annotations

from unittest.mock import patch

import pytest
from afd.testing import assert_success

from botcore.commands.changeset import changeset_consume, changeset_create


@pytest.fixture()
def workspace(tmp_path):
    (tmp_path / ".git").mkdir()
    (tmp_path / "CHANGELOG.md").write_text(
        "# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-01-01\n\n- Initial release\n",
        encoding="utf-8",
    )
    with patch("botcore.commands.changeset.find_workspace", return_value=tmp_path):
        yield tmp_path


async def _consume(change_type: str, description: str, version: str | None) -> None:
    assert_success(await changeset_create(change_type, description))
    assert_success(await changeset_consume(version=version))


async def test_first_consume_adds_the_entry(workspace):
    await _consume("fixed", "First fix", None)

    assert "- First fix" in (workspace / "CHANGELOG.md").read_text(encoding="utf-8")


@pytest.mark.parametrize("version", [None, "0.2.0"], ids=["unreleased", "versioned"])
async def test_later_consume_keeps_earlier_entries(workspace, version):
    await _consume("fixed", "First fix", None)
    await _consume("added", "Second change", version)

    changelog = (workspace / "CHANGELOG.md").read_text(encoding="utf-8")
    assert "- Second change" in changelog
    assert "- First fix" in changelog, "an earlier [Unreleased] entry was lost"


@pytest.mark.parametrize("version", [None, "0.2.0"], ids=["unreleased", "versioned"])
async def test_consume_merges_into_hand_written_section(workspace, version):
    """Entries join their category's heading, and other text keeps its place."""
    changelog = workspace / "CHANGELOG.md"
    changelog.write_text(
        "# Changelog\n\n## [Unreleased]\n\nA note.\n\n### Migration\n\nRun the script.\n\n"
        "### Fixed\n\n- By hand\n  over two lines\n\n"
        "## 0.1.0\n\n### Fixed\n\n- Old fix\n",
        encoding="utf-8",
    )
    assert_success(await changeset_create("added", "New feature"))
    await _consume("fixed", "New fix", version)

    text = changelog.read_text(encoding="utf-8")
    if version:
        fresh, text = text.split(f"## [{version}] - ", 1)
        assert fresh == "# Changelog\n\n## [Unreleased]\n\n"
    assert text.split("\n\n", 1 if version else 2)[-1] == (
        "A note.\n\n### Migration\n\nRun the script.\n\n"
        "### Added\n\n- New feature\n\n"
        "### Fixed\n\n- By hand\n  over two lines\n- New fix\n"
        "## 0.1.0\n\n### Fixed\n\n- Old fix\n"
    )


async def test_consume_ignores_a_commented_out_category(workspace):
    """An entry filed under a heading inside a comment would never be shown."""
    changelog = workspace / "CHANGELOG.md"
    changelog.write_text("## [Unreleased]\n\n<!--\n### Added\n-->\n", encoding="utf-8")
    await _consume("added", "New feature", None)

    assert changelog.read_text(encoding="utf-8") == (
        "## [Unreleased]\n\n<!--\n### Added\n-->\n\n### Added\n\n- New feature\n"
    )
