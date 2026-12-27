"""Tests for botcore.commands.dev.quality — coverage and dependency checking."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock, patch

from afd.testing import assert_error, assert_success

from botcore.commands.dev.quality import (
    _check_cargo_deps,
    _check_npm_deps,
    _collect_all_deps,
    dev_check_coverage,
    dev_check_deps,
)

# ── _collect_all_deps ────────────────────────────────────────────────────


def test_collect_all_deps(tmp_path) -> None:
    """Collects dependency names from pyproject.toml."""
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "test"\ndependencies = [\n'
        '  "requests>=2.28",\n  "pydantic[email]>=2.0",\n  "aiohttp"\n]\n'
    )
    deps = _collect_all_deps(tmp_path)
    assert "requests" in deps
    assert "pydantic" in deps
    assert "aiohttp" in deps


def test_collect_all_deps_no_file(tmp_path) -> None:
    """Returns empty list when no pyproject.toml."""
    deps = _collect_all_deps(tmp_path)
    assert deps == []


def test_collect_all_deps_no_dependencies(tmp_path) -> None:
    """Returns empty list when no dependencies declared."""
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "test"\n')
    deps = _collect_all_deps(tmp_path)
    assert deps == []


# ── dev_check_coverage ───────────────────────────────────────────────────


async def test_check_coverage_no_workspace() -> None:
    """Returns error when no workspace found."""
    with patch("botcore.commands.dev.quality.find_workspace", return_value=None):
        result = await dev_check_coverage()

    assert_error(result, "NO_WORKSPACE")


def _fake_pytest_cov(coverage_data: dict):
    """Build an AsyncMock side_effect that writes coverage JSON to --cov-report=json:<path>."""

    async def _side_effect(_module, args, **_kwargs):
        for arg in args:
            if arg.startswith("--cov-report=json:"):
                report_path = Path(arg.split("json:", 1)[1])
                report_path.write_text(json.dumps(coverage_data), encoding="utf-8")
        return {"success": True, "output": "", "error": None}

    return _side_effect


async def test_check_coverage_python_success(tmp_path) -> None:
    """Python coverage check succeeds when above threshold."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\ncoverage_threshold = 70\n")
    coverage_data = {"totals": {"percent_covered": 85.5}}

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch(
            "botcore.commands.dev.quality.run_python_module",
            side_effect=_fake_pytest_cov(coverage_data),
        ),
    ):
        result = await dev_check_coverage(language="python")

    data = assert_success(result)
    assert data["coverage"] == 85.5
    assert data["status"] == "passing"


async def test_check_coverage_python_below_threshold(tmp_path) -> None:
    """Python coverage check fails when below threshold."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\ncoverage_threshold = 90\n")
    coverage_data = {"totals": {"percent_covered": 50.0}}

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch(
            "botcore.commands.dev.quality.run_python_module",
            side_effect=_fake_pytest_cov(coverage_data),
        ),
    ):
        result = await dev_check_coverage(language="python")

    assert_error(result, "COVERAGE_TOO_LOW")


async def test_check_coverage_python_no_data(tmp_path) -> None:
    """Python coverage check errors when no coverage.json."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\n")

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.quality.run_python_module", new_callable=AsyncMock),
    ):
        result = await dev_check_coverage(language="python")

    assert_error(result, "NO_COVERAGE_DATA")


async def test_check_coverage_typescript(tmp_path) -> None:
    """TS coverage dispatches to vitest and enforces threshold on parsed coverage."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\n")

    async def _fake_vitest(_tool, args, **_kwargs):
        for arg in args:
            if arg.startswith("--coverage.reportsDirectory="):
                report_dir = Path(arg.split("=", 1)[1])
                (report_dir / "coverage-summary.json").write_text(
                    '{"total": {"lines": {"pct": 50.0}}}',
                    encoding="utf-8",
                )
        return {"success": True, "output": "", "error": None}

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.quality.run_external_tool", side_effect=_fake_vitest),
    ):
        result = await dev_check_coverage(language="typescript")

    assert_error(result, "COVERAGE_TOO_LOW")  # 50.0 < 80 default


async def test_check_coverage_typescript_not_available(tmp_path) -> None:
    """TS coverage errors when vitest not found."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\n")

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.quality.run_external_tool", new_callable=AsyncMock) as mock,
    ):
        mock.return_value = None
        result = await dev_check_coverage(language="typescript")

    assert_error(result, "NO_COVERAGE_DATA")


async def test_check_coverage_rust_not_available(tmp_path) -> None:
    """Rust coverage errors when tarpaulin not found."""
    (tmp_path / "pyproject.toml").write_text("[tool.botcore]\n")

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.quality.run_external_tool", new_callable=AsyncMock) as mock,
    ):
        mock.return_value = None
        result = await dev_check_coverage(language="rust")

    assert_error(result, "NO_COVERAGE_DATA")


async def test_check_coverage_warning_zone(tmp_path) -> None:
    """Coverage between threshold and warn_threshold returns warning status."""
    (tmp_path / "pyproject.toml").write_text(
        "[tool.botcore]\ncoverage_threshold = 60\ncoverage_warn_threshold = 90\n"
    )
    coverage_data = {"totals": {"percent_covered": 75.0}}

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch(
            "botcore.commands.dev.quality.run_python_module",
            side_effect=_fake_pytest_cov(coverage_data),
        ),
    ):
        result = await dev_check_coverage(language="python")

    data = assert_success(result)
    assert data["status"] == "warning"


# ── _check_npm_deps ──────────────────────────────────────────────────────


async def test_check_npm_deps_with_outdated(tmp_path) -> None:
    """npm deps check reports outdated packages."""
    with patch(
        "botcore.commands.dev.quality.run_external_tool",
        new_callable=AsyncMock,
    ) as mock_tool:
        mock_tool.return_value = {
            "success": True,
            "output": json.dumps({"lodash": {"current": "4.0.0", "wanted": "4.17.21"}}),
            "error": None,
        }
        result = await _check_npm_deps(tmp_path)

    data = assert_success(result)
    assert "lodash" in data["outdated"]


async def test_check_npm_deps_all_current(tmp_path) -> None:
    """npm deps check reports all current when no outdated."""
    with patch(
        "botcore.commands.dev.quality.run_external_tool",
        new_callable=AsyncMock,
    ) as mock_tool:
        mock_tool.return_value = {"success": True, "output": "{}", "error": None}
        result = await _check_npm_deps(tmp_path)

    data = assert_success(result)
    assert data["outdated"] == []


async def test_check_npm_deps_invalid_json(tmp_path) -> None:
    """npm deps handles invalid JSON output."""
    with patch(
        "botcore.commands.dev.quality.run_external_tool",
        new_callable=AsyncMock,
    ) as mock_tool:
        mock_tool.return_value = {"success": True, "output": "not json", "error": None}
        result = await _check_npm_deps(tmp_path)

    data = assert_success(result)
    assert data["outdated"] == []


# ── _check_cargo_deps ────────────────────────────────────────────────────


async def test_check_cargo_deps_outdated(tmp_path) -> None:
    """Cargo deps check reports outdated crates."""
    cargo_output = json.dumps(
        {
            "dependencies": [
                {"name": "serde", "current": "1.0.0", "latest": "1.0.200"},
            ],
        }
    )
    with patch(
        "botcore.commands.dev.quality.run_external_tool",
        new_callable=AsyncMock,
    ) as mock_tool:
        mock_tool.return_value = {"success": True, "output": cargo_output, "error": None}
        result = await _check_cargo_deps(tmp_path)

    data = assert_success(result)
    assert "serde" in data["outdated"]


async def test_check_cargo_deps_not_found(tmp_path) -> None:
    """Cargo deps check errors when cargo-outdated not found."""
    with patch(
        "botcore.commands.dev.quality.run_external_tool",
        new_callable=AsyncMock,
    ) as mock_tool:
        mock_tool.return_value = None
        result = await _check_cargo_deps(tmp_path)

    assert_error(result, "CARGO_OUTDATED_NOT_FOUND")


# ── dev_check_deps (integration) ────────────────────────────────────────


async def test_check_deps_no_workspace() -> None:
    """dev_check_deps errors without workspace."""
    with patch("botcore.commands.dev.quality.find_workspace", return_value=None):
        result = await dev_check_deps()

    assert_error(result, "NO_WORKSPACE")


async def test_check_deps_rust_dispatch(tmp_path) -> None:
    """dev_check_deps dispatches to cargo-outdated for Rust."""
    (tmp_path / "Cargo.toml").write_text('[package]\nname = "test"')

    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch("botcore.commands.dev.quality.run_external_tool", new_callable=AsyncMock) as mock,
    ):
        mock.return_value = {"success": True, "output": '{"dependencies": []}', "error": None}
        result = await dev_check_deps(language="rust")

    assert_success(result)


def _init_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "README.md").write_text("hi\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, check=True)


def test_dev_check_deps_staged_ignores_comments_prose_and_keeps_multiple_per_line(
    tmp_path: Path,
) -> None:
    """_collect_staged_deps ignores comments/prose and keeps multiple deps per line (#6035)."""
    from botcore.commands.dev.dependencies import _collect_staged_deps

    repo = tmp_path / "repo"
    _init_git_repo(repo)
    (repo / "pyproject.toml").write_text(
        '[project]\nname = "demo"\ndescription = "old"\ndependencies = []\n', encoding="utf-8"
    )
    subprocess.run(["git", "add", "pyproject.toml"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init pyproject"], cwd=repo, check=True)

    (repo / "pyproject.toml").write_text(
        '[project]\nname = "demo"\n'
        "# note about pytest\n"
        'description = "My requests helper"\n'
        'dependencies = ["requests>=2.28", "pydantic>=2.0"]\n',
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "pyproject.toml"], cwd=repo, check=True)

    deps = _collect_staged_deps(repo)
    assert set(deps) == {"requests", "pydantic"}, f"unexpected staged deps: {deps}"


def test_collect_staged_deps_requirements_ignores_comments_and_flags(tmp_path: Path) -> None:
    """requirements.txt staged parsing skips comments and pip option flags (#6035)."""
    from botcore.commands.dev.dependencies import _collect_staged_deps

    repo = tmp_path / "repo"
    _init_git_repo(repo)
    (repo / "requirements.txt").write_text("", encoding="utf-8")
    subprocess.run(["git", "add", "requirements.txt"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init reqs"], cwd=repo, check=True)

    (repo / "requirements.txt").write_text(
        "# comment about pytest\n-r base.txt\n  httpx>=0.27\n", encoding="utf-8"
    )
    subprocess.run(["git", "add", "requirements.txt"], cwd=repo, check=True)

    deps = _collect_staged_deps(repo)
    assert set(deps) == {"httpx"}


def test_collect_staged_deps_poetry_uv_and_build_system(tmp_path: Path) -> None:
    """Staged deps include Poetry, uv dev-dependencies, and build-system requires."""
    from botcore.commands.dev.dependencies import _collect_staged_deps

    repo = tmp_path / "repo"
    _init_git_repo(repo)
    (repo / "pyproject.toml").write_text(
        '[build-system]\nrequires = []\n\n[tool.poetry.dependencies]\npython = "^3.11"\n',
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "pyproject.toml"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init pyproject"], cwd=repo, check=True)

    (repo / "pyproject.toml").write_text(
        '[build-system]\nrequires = ["hatchling>=1.25"]\n\n'
        '[tool.uv]\ndev-dependencies = ["pytest>=8.0"]\n\n'
        '[tool.poetry.dependencies]\npython = "^3.11"\nrequests = "^2.32"\n\n'
        '[tool.poetry.group.lint.dependencies]\nruff = "^0.9"\n',
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "pyproject.toml"], cwd=repo, check=True)

    deps = _collect_staged_deps(repo)
    assert set(deps) == {"hatchling", "pytest", "requests", "ruff"}


def test_collect_staged_deps_diff_fallback_ignores_inline_comment_quotes() -> None:
    """Fallback diff parser ignores quoted tokens inside trailing '#' comments."""
    from botcore.commands.dev.dependencies import _collect_staged_pyproject_deps_from_diff

    diff = '+++\n+"requests>=2.28",  # replaces "urllib3"\n'
    assert _collect_staged_pyproject_deps_from_diff(diff) == ["requests"]


async def test_dev_check_deps_fails_on_git_pip_and_pypi_errors(tmp_path: Path) -> None:
    """dev_check_deps fails closed with suggestions when git, pip, or PyPI fail."""
    # 1. Non-git workspace -> GIT_DIFF_FAILED
    with patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path):
        git_err = assert_error(
            await dev_check_deps(staged_only=True, language="python"), "GIT_DIFF_FAILED"
        )
    assert git_err.suggestion

    # 2. Missing pip executable -> TOOL_UNAVAILABLE
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "demo"\ndependencies = ["requests>=2.0"]\n', encoding="utf-8"
    )
    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch(
            "botcore.commands.dev.dependencies.subprocess.run",
            side_effect=FileNotFoundError("pip not found"),
        ),
    ):
        pip_err = assert_error(
            await dev_check_deps(staged_only=False, language="python"), "TOOL_UNAVAILABLE"
        )
    assert pip_err.suggestion

    # 3. Unreachable PyPI -> PYPI_CHECK_FAILED
    import httpx

    fake_client = AsyncMock()
    fake_client.__aenter__.return_value = fake_client
    fake_client.get.side_effect = httpx.ConnectError("network down")
    with (
        patch("botcore.commands.dev.quality.find_workspace", return_value=tmp_path),
        patch(
            "botcore.commands.dev.dependencies.subprocess.run",
            return_value=subprocess.CompletedProcess(
                args=[], returncode=0, stdout="Name: requests\nVersion: 2.28.0\n", stderr=""
            ),
        ),
        patch("httpx.AsyncClient", return_value=fake_client),
    ):
        pypi_err = assert_error(
            await dev_check_deps(staged_only=False, language="python"), "PYPI_CHECK_FAILED"
        )
    assert pypi_err.suggestion
