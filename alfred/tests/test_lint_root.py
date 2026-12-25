"""Folders above a project change neither which files are linted nor which rules apply."""

from pathlib import Path, PureWindowsPath

import pytest

from alfred.commands.lint import alfred_lint
from alfred.linter import AFDLinter, Language, LintResult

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


# Breaks all three UI rules: direct fetch, business logic in UI and layer imports.
UI_CODE = """import { load } from '../services/orders';
export const total = (rows) => rows.reduce((a, b) => a + b, 0);
export const pull = () => fetch('/orders');
"""
UI_RULES = {"afd-no-direct-fetch", "afd-no-business-in-ui", "afd-layer-imports"}
# Below a folder of `ui/`, so linting that folder or the file needs the root above.
UI_FILE = "src/ui/cart/total.ts"
SERVER_FILE = "src/server/orders.ts"


def _project(root: Path, marker: str | None = ".git/HEAD", text: str = "") -> Path:
    """A made-up project with the same code in a UI folder, a server folder and `gui/`."""
    for name in (UI_FILE, SERVER_FILE, "src/gui/window.ts"):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(UI_CODE, encoding="utf-8")
    if marker:
        (root / marker).parent.mkdir(parents=True, exist_ok=True)
        (root / marker).write_text(text, encoding="utf-8")
    return root


async def _findings(path: Path, project: Path, **options: object) -> set[tuple[str, str, int]]:
    """Each finding as (file below the project, rule, line)."""
    result = await alfred_lint(path=str(path), **options)  # type: ignore[arg-type]
    assert result.data is not None
    return {
        (Path(issue["file"]).relative_to(project).as_posix(), issue["rule"], issue["line"])
        for issue in result.data["issues"]
    }


def _rules_by_file(findings: set[tuple[str, str, int]]) -> dict[str, set[str]]:
    rules: dict[str, set[str]] = {}
    for file, rule, _ in findings:
        rules.setdefault(file, set()).add(rule)
    return rules


@pytest.mark.asyncio
@pytest.mark.parametrize("above", ["ui", "views", "components", "app/pages"])
async def test_a_ui_folder_above_the_project_adds_no_findings(tmp_path: Path, above: str) -> None:
    below_ui = _project(tmp_path / above / "my-app")
    elsewhere = _project(tmp_path / "work" / "my-app")

    findings = await _findings(below_ui, below_ui)

    assert _rules_by_file(findings) == {UI_FILE: UI_RULES}
    assert findings == await _findings(elsewhere, elsewhere)


@pytest.mark.asyncio
@pytest.mark.parametrize("part", ["src/ui", "src/ui/cart", UI_FILE, SERVER_FILE])
async def test_a_part_of_a_project_gives_the_projects_findings(tmp_path: Path, part: str) -> None:
    project = _project(tmp_path / "ui" / "my-app")
    whole = await _findings(project, project)

    result = await alfred_lint(path=str(project / part))

    assert result.data is not None
    assert result.data["files_checked"] == 1
    assert await _findings(project / part, project) == {
        finding for finding in whole if finding[0].startswith(part)
    }


@pytest.mark.asyncio
async def test_a_relative_path_gives_the_projects_findings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(_project(tmp_path / "my-app") / "src" / "ui" / "cart")

    result = await alfred_lint(path=".")

    assert result.data is not None
    assert {(issue["file"], issue["rule"]) for issue in result.data["issues"]} == {
        ("total.ts", rule) for rule in UI_RULES
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("marker", "text"),
    [
        (".git", "gitdir: /elsewhere/.git/worktrees/my-app\n"),
        ("botcore.toml", ""),
    ],
)
async def test_a_worktree_or_a_config_marks_the_project_root(
    tmp_path: Path, marker: str, text: str
) -> None:
    project = _project(tmp_path / "ui" / "my-app", marker, text)

    for path in (project, project / "src" / "ui" / "cart"):
        assert _rules_by_file(await _findings(path, project)) == {UI_FILE: UI_RULES}


@pytest.mark.asyncio
async def test_an_empty_botcore_table_marks_the_project_root(tmp_path: Path) -> None:
    project = _project(tmp_path / "ui" / "my-app", "pyproject.toml", "[tool.botcore]\n")

    for path in (project, project / "src" / "ui" / "cart"):
        assert _rules_by_file(await _findings(path, project)) == {UI_FILE: UI_RULES}


@pytest.mark.asyncio
async def test_a_project_inside_the_linted_folder_has_its_own_root(tmp_path: Path) -> None:
    outer = _project(tmp_path / "outer")
    inner = _project(outer / "ui" / "inner")

    rules = _rules_by_file(await _findings(outer, outer))

    assert rules == {UI_FILE: UI_RULES, f"ui/inner/{UI_FILE}": UI_RULES}
    assert _rules_by_file(await _findings(inner, outer)) == {f"ui/inner/{UI_FILE}": UI_RULES}


@pytest.mark.asyncio
async def test_without_a_root_the_linted_folder_keeps_its_own_name(tmp_path: Path) -> None:
    folder = _project(tmp_path / "ui" / "my-app", marker=None)

    assert _rules_by_file(await _findings(folder, folder)) == {UI_FILE: UI_RULES}
    ui = folder / "src" / "ui"
    assert _rules_by_file(await _findings(ui, folder)) == {UI_FILE: UI_RULES}


@pytest.mark.parametrize(
    ("path", "rules"),
    [(r"src\ui\cart.ts", UI_RULES), (r"src\gui\window.ts", set())],
)
def test_windows_separators_match_whole_folder_names(path: str, rules: set[str]) -> None:
    result = LintResult()

    AFDLinter()._lint_file(
        Path("cart.ts"), UI_CODE, Language.TYPESCRIPT, result, PureWindowsPath(path)
    )

    assert {issue.rule for issue in result.issues} == rules


@pytest.mark.asyncio
async def test_path_excludes_still_match_the_reported_path(tmp_path: Path) -> None:
    project = _project(tmp_path / "ui" / "my-app")
    excludes = {rule: ["ui/my-app/src/ui/"] for rule in UI_RULES}

    result = await alfred_lint(path=str(project), rule_path_excludes=excludes)

    assert result.data is not None
    assert result.data["issues"] == []
    assert result.data["suppressed"]["by_reason"] == {"rule-path-exclude": 3}
