"""A checkout that itself sits under a skipped directory name is still linted."""

from pathlib import Path

import pytest

from alfred.commands.lint import alfred_lint

UNNAMED = "async def handler(input) -> dict:\n    return {}\n"


async def _errors_in(root: Path) -> int:
    root.mkdir(parents=True)
    (root / "commands.py").write_text(UNNAMED, encoding="utf-8")
    result = await alfred_lint(path=str(root))
    assert result.success
    assert result.data is not None
    return result.data["error_count"]


@pytest.mark.asyncio
async def test_lints_a_checkout_in_an_ordinary_folder(tmp_path: Path) -> None:
    assert await _errors_in(tmp_path / "checkout") == 1


@pytest.mark.asyncio
async def test_lints_a_checkout_under_a_claude_worktree(tmp_path: Path) -> None:
    assert await _errors_in(tmp_path / ".claude" / "worktrees" / "checkout") == 1


@pytest.mark.asyncio
# "chrome-profile-1" matches only SKIP_PATH_PATTERNS; the others are in SKIP_DIRS.
@pytest.mark.parametrize("above", ["build", "target", "chrome-profile-1"])
async def test_skips_by_name_only_below_the_linted_folder(tmp_path: Path, above: str) -> None:
    root = tmp_path / above / "checkout"
    skipped = root / above
    skipped.mkdir(parents=True)
    (skipped / "generated.py").write_text(UNNAMED, encoding="utf-8")
    (root / "commands.py").write_text(UNNAMED, encoding="utf-8")

    result = await alfred_lint(path=str(root))

    assert result.data is not None
    assert result.data["files_checked"] == 1
    assert [Path(issue["file"]).name for issue in result.data["issues"]] == ["commands.py"]
