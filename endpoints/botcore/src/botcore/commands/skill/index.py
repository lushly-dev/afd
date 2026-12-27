"""Generate _index.md for a skills directory."""

from __future__ import annotations

import re
from pathlib import Path

from afd import CommandResult, error, success

from botcore.commands.skill._discovery import discover_local_skills
from botcore.config import load_config
from botcore.utils.workspace import find_workspace

_PIPE_RE = re.compile(r"(\\*)\|")


def _escape_pipes(value: str) -> str:
    """Escape pipe separators for GFM table cells, doubling preceding backslashes."""
    return _PIPE_RE.sub(r"\1\1\\|", value)


def _cell(value: str) -> str:
    """Keep a markdown table cell on one line and escape pipe separators."""
    return _escape_pipes(" ".join(value.split()))


def _skill_filename(skill_dir: Path) -> str:
    """Return the actual skill file name (SKILL.md or skill.md) in `skill_dir`."""
    try:
        names = {entry.name for entry in skill_dir.iterdir()}
    except OSError:
        names = set()
    if "SKILL.md" in names:
        return "SKILL.md"
    if "skill.md" in names:
        return "skill.md"
    return "SKILL.md"


def _build_index(skills_dir: Path) -> str:
    """Build _index.md content from installed skills."""
    local = discover_local_skills(skills_dir)

    lines = [
        "# Skill Index",
        "",
        f"> Auto-generated from `{skills_dir.name}/`. Do not edit manually.",
        "",
        "| Skill | Version | Source | Description |",
        "|-------|---------|--------|-------------|",
    ]

    for dir_name, (skill_dir, manifest) in sorted(local.items()):
        name = _cell(manifest.name if manifest else dir_name)
        version = _cell(manifest.version) if manifest else "—"
        source = _cell(manifest.source) if manifest and manifest.source else "—"
        raw_desc = (
            " ".join(manifest.description.split()) if manifest and manifest.description else ""
        )
        if raw_desc:
            desc = raw_desc[:80] + ("…" if len(raw_desc) > 80 else "")
            desc = _escape_pipes(desc)
        else:
            desc = "—"
        skill_file = _skill_filename(skill_dir)
        lines.append(f"| [{name}](./{dir_name}/{skill_file}) | {version} | {source} | {desc} |")

    lines.append("")
    lines.append(f"**Total:** {len(local)} skills")
    lines.append("")

    return "\n".join(lines)


async def skill_index(
    write: bool = True,
) -> CommandResult[dict]:
    """Generate a _index.md file listing all installed skills.

    Args:
        write: If True, write the file. If False, return content only (dry run).
    """
    ws = find_workspace()
    if not ws:
        return error(
            "NO_WORKSPACE",
            "Could not find workspace root",
            suggestion="Run from within a Git repository",
        )

    config = load_config(workspace=ws)
    skills_dir = ws / config.skills.source_dir

    if not skills_dir.is_dir():
        return error(
            "NO_SKILLS_DIR",
            f"Skills directory not found: {skills_dir}",
            suggestion="Run skill_seed first or create .claude/skills/",
        )

    content = _build_index(skills_dir)

    if write:
        index_path = skills_dir / "_index.md"
        index_path.write_text(content, encoding="utf-8")
        return success(data={"path": str(index_path), "content": content, "written": True})

    return success(data={"content": content, "written": False})
