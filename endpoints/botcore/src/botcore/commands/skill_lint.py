"""Skill lint by path: the entry point behind ``botcore skill-lint [path]``.

It runs the same rules as ``skill_lint`` (``botcore.commands.skill.lint``, which lists
them) over any directory, rather than the workspace's configured skills directory. The
listing budget comes from the workspace containing the path, or the default outside one.
"""

from __future__ import annotations

import os
from pathlib import Path

from afd import CommandResult, error, success
from afd.core.metadata import Warning as AfdWarning

from botcore.commands.skill.lint import find_skill_file, lint_skill_dirs, summarize
from botcore.config import SkillsConfig, load_config
from botcore.context import current_context
from botcore.utils.walk import DEFAULT_SKIP_DIRS, walk_files
from botcore.utils.workspace import find_workspace


def _discover_skill_dirs(root: Path) -> list[Path]:
    """Recursively find all directories containing a SKILL.md or skill.md.

    Skips installed, cached, VCS and build-output directories (``DEFAULT_SKIP_DIRS``)
    before entering them.
    """
    if not root.is_dir():
        return []

    skill_dirs = {
        child.parent
        for child in walk_files(
            root,
            skip_dirs=DEFAULT_SKIP_DIRS,
            names=("SKILL.md", "skill.md"),
            case_insensitive=os.name == "nt",
        )
    }

    # By name parts, case-sensitively on every system, as the workspace lint orders skills:
    # Windows paths compare case-insensitively.
    return sorted(skill_dirs, key=lambda path: path.parts)


def _listing_budget(target: Path) -> tuple[int, str | None]:
    """The [skills] listing_budget of the workspace containing target, else the default.

    A config that fails to load leaves the default in place and is reported, because
    linting skills shouldn't depend on the rest of the workspace's config being valid.
    """
    ws = find_workspace(target)
    if not ws:
        return SkillsConfig().listing_budget, None
    try:
        return load_config(workspace=ws).skills.listing_budget, None
    except Exception as exc:  # pydantic validation, TOML or OS errors
        return SkillsConfig().listing_budget, f"{type(exc).__name__}: {exc}".splitlines()[0]


async def skill_lint_spec(
    path: str | None = None,
) -> CommandResult[dict]:
    """Lint SKILL.md files under a path with the shared skill rules (SK001-SK020).

    Args:
        path: Directory containing skills (or a single skill directory).
              Defaults to the host's target, or the current working directory outside one.
    """
    context = current_context()
    if path is None:
        target = context.target if context is not None and context.target else Path.cwd()
    else:
        target = Path(path).resolve()

    if not target.exists():
        return error(
            "PATH_NOT_FOUND",
            f"Path does not exist: {target}",
            suggestion="Provide a valid directory path containing skills",
        )

    if not target.is_dir():
        return error(
            "NOT_A_DIRECTORY",
            f"Path is not a directory: {target}",
            suggestion="Provide a directory path, not a file path",
        )

    # If the target itself contains a SKILL.md, lint just that one skill
    skill_dirs = [target] if find_skill_file(target) else _discover_skill_dirs(target)

    if not skill_dirs:
        return error(
            "NO_SKILLS_FOUND",
            f"No SKILL.md files found in: {target}",
            suggestion="Provide a directory containing skill subdirectories with SKILL.md files",
        )

    budget, config_error = _listing_budget(target)
    linted, raw_listing = lint_skill_dirs(skill_dirs, budget)
    listing: dict[str, object] = dict(raw_listing)
    if config_error:
        listing["config_error"] = config_error
    results = [
        {"skill": r["skill"], "path": str(skill_dir), "issues": r["violations"]}
        for r, skill_dir in zip(linted, skill_dirs, strict=True)
    ]
    totals = summarize(results, "issues")

    data = {
        "path": str(target),
        **totals,
        "skills": results,
        "listing": listing,
        "success": totals["errors"] == 0,
    }

    if totals["errors"] > 0:
        return success(
            data=data,
            warnings=[
                AfdWarning(
                    code="LINT_ERRORS",
                    message=f"{totals['errors']} error(s) found across {len(results)} skill(s)",
                )
            ],
            suggestions=["Fix all errors before deploying skills"],
        )

    return success(
        data=data,
        suggestions=["All skills pass the skill lint rules"],
    )
