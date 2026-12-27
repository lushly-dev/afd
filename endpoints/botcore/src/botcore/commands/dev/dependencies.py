"""Dependency discovery and PyPI version checks behind ``dev_check_deps``."""

from __future__ import annotations

import re
import subprocess
import tomllib
from pathlib import Path

from afd import CommandResult, error, success

_PEP508_NAME_RE = re.compile(
    r"^\s*([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\s*(?:\[|==|!=|<=|>=|<|>|~=|===|@|;|$))"
)
_TOML_DEP_KEY_RE = re.compile(r"^\s*([a-zA-Z0-9_.-]+)\s*=")
_QUOTED_STR_RE = re.compile(r"""["']([^"']+)["']""")


class _DepsToolError(RuntimeError):
    """Raised when an underlying tool (git, pip, PyPI) cannot run or fails."""

    def __init__(self, code: str, message: str, suggestion: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.suggestion = suggestion


def _strip_unquoted_comment(line: str) -> str:
    """Remove trailing '#' comments outside single- or double-quoted strings."""
    quote: str | None = None
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
        else:
            if ch in ('"', "'"):
                quote = ch
            elif ch == "#":
                return line[:idx]
    return line


def _dep_name_from_spec(spec: str) -> str | None:
    """Extract a normalized PEP 508 package name from a requirement string, or None."""
    cleaned = spec.split("#", 1)[0].strip()
    if not cleaned or cleaned.startswith("-"):
        return None
    match = _PEP508_NAME_RE.match(cleaned)
    return match.group(1).lower() if match else None


def _collect_pep508_list(items: object, specs: set[tuple[str, str]]) -> None:
    """Add normalized (package_name, spec) pairs from a list of PEP 508 strings."""
    if not isinstance(items, list):
        return
    for item in items:
        if isinstance(item, str):
            name = _dep_name_from_spec(item)
            if name:
                specs.add((name, item))


def _collect_poetry_table(table: object, specs: set[tuple[str, str]]) -> None:
    """Add normalized (package_name, spec) pairs from a Poetry dependency table."""
    if not isinstance(table, dict):
        return
    for pkg, constraint in table.items():
        if not isinstance(pkg, str):
            continue
        pkg_lower = pkg.strip().lower()
        if not pkg_lower or pkg_lower == "python":
            continue
        specs.add((pkg_lower, f"poetry:{pkg_lower}={constraint!r}"))


def _extract_pyproject_dep_specs(data: dict) -> set[tuple[str, str]]:
    """Extract (package_name, spec_key) pairs from a parsed pyproject.toml dict."""
    specs: set[tuple[str, str]] = set()

    project = data.get("project")
    if isinstance(project, dict):
        _collect_pep508_list(project.get("dependencies"), specs)
        opt_deps = project.get("optional-dependencies")
        if isinstance(opt_deps, dict):
            for group in opt_deps.values():
                _collect_pep508_list(group, specs)

    dep_groups = data.get("dependency-groups")
    if isinstance(dep_groups, dict):
        for group in dep_groups.values():
            _collect_pep508_list(group, specs)

    build_system = data.get("build-system")
    if isinstance(build_system, dict):
        _collect_pep508_list(build_system.get("requires"), specs)

    tool = data.get("tool")
    if isinstance(tool, dict):
        uv = tool.get("uv")
        if isinstance(uv, dict):
            _collect_pep508_list(uv.get("dev-dependencies"), specs)
        poetry = tool.get("poetry")
        if isinstance(poetry, dict):
            _collect_poetry_table(poetry.get("dependencies"), specs)
            _collect_poetry_table(poetry.get("dev-dependencies"), specs)
            groups = poetry.get("group")
            if isinstance(groups, dict):
                for group_cfg in groups.values():
                    if isinstance(group_cfg, dict):
                        _collect_poetry_table(group_cfg.get("dependencies"), specs)

    return specs


def _load_git_pyproject(ws: Path, rev_path: str) -> dict | None:
    """Read and parse a pyproject.toml revision from git, or return None."""
    try:
        res = subprocess.run(
            ["git", "show", rev_path],
            cwd=ws,
            capture_output=True,
            text=True,
        )
    except OSError:
        return None
    if res.returncode != 0 or not res.stdout.strip():
        return None
    try:
        parsed = tomllib.loads(res.stdout)
    except tomllib.TOMLDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _collect_staged_pyproject_deps_from_diff(diff_stdout: str) -> list[str]:
    """Fallback diff parser when git index TOML is unavailable (e.g. mocked diffs)."""
    packages: list[str] = []
    for line in diff_stdout.splitlines():
        if not line.startswith("+") or line.startswith("+++"):
            continue
        body = _strip_unquoted_comment(line[1:]).strip()
        if not body or body.startswith("["):
            continue
        key_match = _TOML_DEP_KEY_RE.match(body)
        if key_match and "dep" not in key_match.group(1).lower():
            continue
        for quoted in _QUOTED_STR_RE.findall(body):
            name = _dep_name_from_spec(quoted)
            if name:
                packages.append(name)
    return packages


def _parse_version(version: str) -> tuple[int, int, int]:
    """Parse version string into (major, minor, patch) tuple."""
    match = re.match(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?", version)
    if not match:
        return (0, 0, 0)
    major = int(match.group(1)) if match.group(1) else 0
    minor = int(match.group(2)) if match.group(2) else 0
    patch = int(match.group(3)) if match.group(3) else 0
    return (major, minor, patch)


def _run_git_diff_staged(ws: Path, filename: str) -> str:
    """Run ``git diff --cached --unified=0 <filename>`` or raise ``_DepsToolError``."""
    try:
        result = subprocess.run(
            ["git", "diff", "--cached", "--unified=0", "--", filename],
            cwd=ws,
            capture_output=True,
            text=True,
        )
    except OSError as exc:
        raise _DepsToolError(
            "TOOL_EXECUTION_ERROR",
            str(exc),
            "Verify git is installed and accessible",
        ) from exc
    if result.returncode != 0:
        raise _DepsToolError(
            "GIT_DIFF_FAILED",
            (result.stderr or "").strip() or f"git diff failed for {filename}",
            "Run from within a valid Git repository with git available",
        )
    return result.stdout


def _collect_staged_deps(ws: Path) -> list[str]:
    """Collect dependency names from staged git changes."""
    packages: list[str] = []

    pyproject_diff = _run_git_diff_staged(ws, "pyproject.toml")
    if pyproject_diff.strip():
        staged_toml = _load_git_pyproject(ws, ":./pyproject.toml")
        if staged_toml is not None:
            head_toml = _load_git_pyproject(ws, "HEAD:./pyproject.toml") or {}
            added_specs = _extract_pyproject_dep_specs(staged_toml) - _extract_pyproject_dep_specs(
                head_toml
            )
            for name, _spec in sorted(added_specs):
                packages.append(name)
        else:
            packages.extend(_collect_staged_pyproject_deps_from_diff(pyproject_diff))

    req_file = ws / "requirements.txt"
    if req_file.exists():
        req_diff = _run_git_diff_staged(ws, "requirements.txt")
        for line in req_diff.splitlines():
            if line.startswith("+") and not line.startswith("+++"):
                req_name = _dep_name_from_spec(line[1:])
                if req_name:
                    packages.append(req_name)

    return packages


def _collect_all_deps(ws: Path) -> list[str]:
    """Collect all declared dependency names from pyproject.toml."""
    packages: list[str] = []
    pyproject = ws / "pyproject.toml"
    if pyproject.exists():
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
        deps = data.get("project", {}).get("dependencies", [])
        for dep in deps:
            match = re.match(r"([a-zA-Z0-9_-]+)", dep)
            if match:
                packages.append(match.group(1).lower())
    return packages


async def _check_pkg_version(
    pkg: str,
    client: object,
    max_major: int,
    max_minor: int,
    outdated: list[str],
    errors: list[dict],
    warnings: list[dict],
) -> None:
    """Check a single package against PyPI and classify staleness."""
    try:
        result = subprocess.run(["pip", "show", pkg], capture_output=True, text=True)
    except OSError as exc:
        raise _DepsToolError(
            "TOOL_UNAVAILABLE",
            f"pip is not available: {exc}",
            "Ensure pip is installed and available on PATH",
        ) from exc
    if result.returncode != 0:
        stderr = (result.stderr or "").strip()
        if "not found" in stderr.lower():
            return
        raise _DepsToolError(
            "DEPS_CHECK_FAILED",
            stderr or f"pip show failed for {pkg} with exit code {result.returncode}",
            "Verify the Python environment and pip installation, then retry",
        )

    installed_version = None
    for line in result.stdout.splitlines():
        if line.startswith("Version:"):
            installed_version = line.split(":", 1)[1].strip()
            break
    if not installed_version:
        return

    try:
        response = await client.get(f"https://pypi.org/pypi/{pkg}/json")  # type: ignore[attr-defined]
    except Exception as exc:
        raise _DepsToolError(
            "PYPI_CHECK_FAILED",
            f"Failed to query PyPI for {pkg}: {exc}",
            "Check network connectivity to PyPI and retry",
        ) from exc
    if response.status_code != 200:
        raise _DepsToolError(
            "PYPI_CHECK_FAILED",
            f"PyPI returned HTTP {response.status_code} for {pkg}",
            "Check network connectivity or verify the package name on PyPI, then retry",
        )

    try:
        latest_version = response.json().get("info", {}).get("version", "")
    except Exception as exc:
        raise _DepsToolError(
            "PYPI_CHECK_FAILED",
            f"Invalid PyPI response for {pkg}: {exc}",
            "Retry the dependency check against PyPI",
        ) from exc
    if not latest_version:
        return

    installed_parts = _parse_version(installed_version)
    latest_parts = _parse_version(latest_version)
    major_behind = latest_parts[0] - installed_parts[0]
    minor_behind = latest_parts[1] - installed_parts[1] if major_behind == 0 else 0

    if major_behind > max_major:
        errors.append(
            {
                "package": pkg,
                "installed": installed_version,
                "latest": latest_version,
                "major_behind": major_behind,
            }
        )
        outdated.append(pkg)
    elif major_behind > 0 or minor_behind > max_minor:
        warnings.append(
            {
                "package": pkg,
                "installed": installed_version,
                "latest": latest_version,
                "major_behind": major_behind,
                "minor_behind": minor_behind,
            }
        )
        outdated.append(pkg)


async def _check_pypi_deps(
    ws: Path,
    config: object,
    staged_only: bool,
) -> CommandResult[dict]:
    """Check Python dependencies against PyPI."""
    try:
        import httpx
    except ImportError:
        return error(
            "MISSING_HTTPX",
            "httpx package required for dependency checking",
            suggestion="Install with: pip install botcore[quality]",
        )

    try:
        packages_to_check = _collect_staged_deps(ws) if staged_only else _collect_all_deps(ws)
    except _DepsToolError as exc:
        return error(exc.code, exc.message, suggestion=exc.suggestion)

    if not packages_to_check:
        return success(
            data={"checked": 0, "outdated": [], "errors": [], "warnings": []},
            reasoning="No new Python dependencies to check",
        )

    packages_to_check = list(set(packages_to_check))
    outdated: list[str] = []
    errors: list[dict] = []
    warnings: list[dict] = []

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            for pkg in packages_to_check:
                await _check_pkg_version(
                    pkg,
                    client,
                    config.deps_max_major_behind,  # type: ignore[attr-defined]
                    config.deps_max_minor_behind,  # type: ignore[attr-defined]
                    outdated,
                    errors,
                    warnings,
                )
    except _DepsToolError as exc:
        return error(exc.code, exc.message, suggestion=exc.suggestion)

    result_data = {
        "checked": len(packages_to_check),
        "packages": packages_to_check,
        "outdated": outdated,
        "errors": errors,
        "warnings": warnings,
    }

    if errors:
        pkg_list = ", ".join(f"{e['package']} ({e['installed']} → {e['latest']})" for e in errors)
        return error(
            "DEPS_TOO_OLD",
            f"Packages significantly outdated: {pkg_list}",
            suggestion="Update with: pip install --upgrade "
            + " ".join(e["package"] for e in errors),
        )

    if warnings:
        pkg_list = ", ".join(w["package"] for w in warnings)
        return success(
            data=result_data,
            reasoning=f"{len(warnings)} package(s) behind latest: {pkg_list}",
        )

    return success(
        data=result_data,
        reasoning=f"All {len(packages_to_check)} checked packages are up-to-date",
    )
