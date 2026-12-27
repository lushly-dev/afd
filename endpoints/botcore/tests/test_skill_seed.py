"""Tests for botcore.commands.skill.seed — skill seeding."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest
from afd.testing import assert_error, assert_success

from botcore.commands.skill._discovery import DiscoveredSkill, discover_available_skills
from botcore.commands.skill.frontmatter import read_skill_manifest
from botcore.commands.skill.renames import RETIRED_SKILLS, SKILL_RENAMES, resolve_rename
from botcore.commands.skill.seed import skill_seed


def _make_source_skill(
    base: Path, name: str, version: str = "1.0.0", source: str | None = None
) -> Path:
    """Create a source skill directory."""
    skill_dir = base / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    source_line = f"\nsource: {source}" if source else ""
    content = (
        f"---\nname: {name}\ndescription: A {name} skill."
        f"{source_line}\nversion: '{version}'\n---\n\nBody.\n"
    )
    (skill_dir / "SKILL.md").write_text(content, encoding="utf-8")
    return skill_dir


def _make_source_skill_with_refs(base: Path, name: str, version: str = "1.0.0") -> Path:
    """Create a source skill with references/ dir."""
    skill_dir = _make_source_skill(base, name, version)
    refs = skill_dir / "references"
    refs.mkdir()
    (refs / "guide.md").write_text("# Guide\n\nContent.", encoding="utf-8")
    return skill_dir


def _setup_workspace(tmp_path: Path) -> Path:
    """Create workspace with pyproject.toml."""
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'\n\n[tool.botcore]\n",
        encoding="utf-8",
    )
    return tmp_path


async def test_seed_no_workspace() -> None:
    """Returns error when no workspace found."""
    with patch("botcore.commands.skill.seed.find_workspace", return_value=None):
        result = await skill_seed()

    assert_error(result, "NO_WORKSPACE")


async def test_seed_no_available_skills(tmp_path: Path) -> None:
    """Returns error when no skills are available."""
    ws = _setup_workspace(tmp_path)
    bundled = tmp_path / "empty_bundled"
    bundled.mkdir()

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch(
            "botcore.commands.skill.seed.discover_available_skills",
            return_value={},
        ),
    ):
        result = await skill_seed()

    assert_error(result, "NO_SKILLS_AVAILABLE")


async def test_seed_creates_new_skills(tmp_path: Path) -> None:
    """Seeds skills into empty project."""
    ws = _setup_workspace(tmp_path)
    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "3.0.0")
    _make_source_skill(source_dir, "testing", "2.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    available = {}
    for name in ["security", "testing"]:
        m = read_skill_manifest(source_dir / name)
        available[name] = DiscoveredSkill(
            name=name, source="botcore", source_path=source_dir / name, manifest=m
        )

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    data = assert_success(result)
    assert sorted(data["seeded"]) == ["security", "testing"]
    assert len(data["skipped"]) == 0

    # Verify files were copied and ownership recorded under metadata:
    security_skill = ws / ".claude" / "skills" / "security" / "SKILL.md"
    assert security_skill.exists()
    content = security_skill.read_text(encoding="utf-8")
    assert content == (
        "---\nname: security\ndescription: A security skill.\n"
        "metadata:\n  source: botcore\n  version: 3.0.0\n---\n\nBody.\n"
    )


async def test_seed_skips_different_source(tmp_path: Path) -> None:
    """Does not overwrite skills owned by a different source."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    skills_dir.mkdir(parents=True)
    # Local skill owned by "custom-plugin"
    _make_source_skill(skills_dir, "security", "1.0.0", source="custom-plugin")

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "5.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    m = read_skill_manifest(source_dir / "security")
    available = {
        "security": DiscoveredSkill(
            name="security", source="botcore", source_path=source_dir / "security", manifest=m
        )
    }

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    data = assert_success(result)
    assert data["seeded"] == []
    assert len(data["skipped"]) == 1
    assert data["skipped"][0]["reason"] == "owned by custom-plugin"


async def test_seed_updates_matching_source(tmp_path: Path) -> None:
    """Updates skills with matching source when update=True."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    skills_dir.mkdir(parents=True)
    _make_source_skill(skills_dir, "security", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "5.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    m = read_skill_manifest(source_dir / "security")
    available = {
        "security": DiscoveredSkill(
            name="security", source="botcore", source_path=source_dir / "security", manifest=m
        )
    }

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed(update=True)

    data = assert_success(result)
    assert data["updated"] == ["security"]


def _make_metadata_skill(base: Path, name: str, source: str, version: str = "1.0.0") -> Path:
    """Create a skill whose ownership is under metadata:."""
    skill_dir = base / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: A {name} skill.\n"
        f"metadata:\n  source: {source}\n  version: {version}\n---\n\nBody.\n",
        encoding="utf-8",
    )
    return skill_dir


@pytest.mark.parametrize("local_form", ["metadata", "top-level"])
async def test_seed_update_reads_ownership_from_metadata_or_top_level(
    tmp_path: Path, local_form: str
) -> None:
    """--update refreshes a botcore-owned copy either way and leaves it in metadata form."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    if local_form == "metadata":
        _make_metadata_skill(skills_dir, "security", "botcore")
    else:
        _make_source_skill(skills_dir, "security", "1.0.0", source="botcore")
    source_dir = tmp_path / "source"
    _make_metadata_skill(source_dir, "security", "botcore", "5.0.0")

    result = await _seed(ws, _discovered(source_dir, "security"), update=True)

    assert assert_success(result)["updated"] == ["security"]
    local = skills_dir / "security"
    assert (local / "SKILL.md").read_bytes() == (source_dir / "security" / "SKILL.md").read_bytes()
    manifest = read_skill_manifest(local)
    assert manifest is not None
    assert (manifest.source, manifest.version) == ("botcore", "5.0.0")


async def test_seed_skips_metadata_owned_by_another_source(tmp_path: Path) -> None:
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_metadata_skill(skills_dir, "security", "custom-plugin")
    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "security", "5.0.0")

    result = await _seed(ws, _discovered(source_dir, "security"), update=True)

    data = assert_success(result)
    assert data["updated"] == []
    assert data["skipped"] == [{"name": "security", "reason": "owned by custom-plugin"}]


async def test_seed_plugin_skill_records_plugin_source_in_metadata(tmp_path: Path) -> None:
    """A plugin copy's own top-level ownership fields move under metadata: on seeding."""
    ws = _setup_workspace(tmp_path)
    plugin_dir = tmp_path / "plugin"
    skill = plugin_dir / "lint-rules"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        "---\nname: lint-rules\nsource: botcore\ndescription: Lint rules.\n"
        "version: '2.1.0'\nportable: true\n---\n\nBody.\n",
        encoding="utf-8",
    )

    result = await _seed(ws, _discovered(plugin_dir, "lint-rules", source="my-plugin"))

    assert assert_success(result)["seeded"] == ["lint-rules"]
    content = (ws / ".claude" / "skills" / "lint-rules" / "SKILL.md").read_text(encoding="utf-8")
    assert content == (
        "---\nname: lint-rules\ndescription: Lint rules.\n"
        "metadata:\n  source: my-plugin\n  version: 2.1.0\n  portable: true\n---\n\nBody.\n"
    )


async def test_seed_bundled_skills_copies_them_byte_for_byte(tmp_path: Path) -> None:
    """Bundled skills already say metadata.source: botcore, so seeding copies them as-is."""
    ws = _setup_workspace(tmp_path)
    bundled = discover_available_skills()

    with patch("botcore.commands.skill.seed.find_workspace", return_value=ws):
        result = await skill_seed(plugin_dirs=[])

    assert sorted(assert_success(result)["seeded"]) == sorted(bundled)
    for name, skill in bundled.items():
        copy = ws / ".claude" / "skills" / name / "SKILL.md"
        assert copy.read_bytes() == (skill.source_path / "SKILL.md").read_bytes()
        manifest = read_skill_manifest(copy.parent)
        assert manifest is not None
        assert manifest.source == "botcore"


async def test_seed_skips_unmanaged(tmp_path: Path) -> None:
    """Does not overwrite unmanaged skills (no source:)."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    skills_dir.mkdir(parents=True)
    # Local skill without source:
    _make_source_skill(skills_dir, "security", "1.0.0")

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "5.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    m = read_skill_manifest(source_dir / "security")
    available = {
        "security": DiscoveredSkill(
            name="security", source="botcore", source_path=source_dir / "security", manifest=m
        )
    }

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    data = assert_success(result)
    assert data["seeded"] == []
    assert any("unmanaged" in s["reason"] for s in data["skipped"])


async def test_seed_dry_run(tmp_path: Path) -> None:
    """Dry run reports what would be seeded without writing."""
    ws = _setup_workspace(tmp_path)
    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "testing", "1.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    m = read_skill_manifest(source_dir / "testing")
    available = {
        "testing": DiscoveredSkill(
            name="testing", source="botcore", source_path=source_dir / "testing", manifest=m
        )
    }

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed(dry_run=True)

    data = assert_success(result)
    assert data["dry_run"] is True
    assert data["seeded"] == ["testing"]
    # File should NOT exist
    assert not (ws / ".claude" / "skills" / "testing").exists()


async def test_seed_include_filter(tmp_path: Path) -> None:
    """include: config filters to only listed skills."""
    ws = _setup_workspace(tmp_path)
    # Override config with include
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\ninclude = ['testing']\n",
        encoding="utf-8",
    )

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "1.0.0")
    _make_source_skill(source_dir, "testing", "1.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    available = {}
    for name in ["security", "testing"]:
        m = read_skill_manifest(source_dir / name)
        available[name] = DiscoveredSkill(
            name=name, source="botcore", source_path=source_dir / name, manifest=m
        )

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    data = assert_success(result)
    assert data["seeded"] == ["testing"]


async def test_seed_skip_filter(tmp_path: Path) -> None:
    """skip: config excludes listed skills."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\nskip = ['security']\n",
        encoding="utf-8",
    )

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill(source_dir, "security", "1.0.0")
    _make_source_skill(source_dir, "testing", "1.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    available = {}
    for name in ["security", "testing"]:
        m = read_skill_manifest(source_dir / name)
        available[name] = DiscoveredSkill(
            name=name, source="botcore", source_path=source_dir / name, manifest=m
        )

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    data = assert_success(result)
    assert data["seeded"] == ["testing"]


async def test_seed_copies_references(tmp_path: Path) -> None:
    """Seed copies the references/ directory along with SKILL.md."""
    ws = _setup_workspace(tmp_path)
    source_dir = tmp_path / "source"
    source_dir.mkdir()
    _make_source_skill_with_refs(source_dir, "testing", "1.0.0")

    from botcore.commands.skill._discovery import DiscoveredSkill
    from botcore.commands.skill.frontmatter import read_skill_manifest

    m = read_skill_manifest(source_dir / "testing")
    available = {
        "testing": DiscoveredSkill(
            name="testing", source="botcore", source_path=source_dir / "testing", manifest=m
        )
    }

    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        result = await skill_seed()

    assert_success(result)
    refs = ws / ".claude" / "skills" / "testing" / "references" / "guide.md"
    assert refs.exists()


# ── Renamed skills (v0.4.0 verb-noun → noun-first) ──────────────────────────


def _discovered(source_dir: Path, *names: str, source: str = "botcore") -> dict:
    """Build a discover_available_skills() result from skills in source_dir."""
    return {
        name: DiscoveredSkill(
            name=name,
            source=source,
            source_path=source_dir / name,
            manifest=read_skill_manifest(source_dir / name),
        )
        for name in names
    }


async def _seed(ws: Path, available: dict, **kwargs):
    with (
        patch("botcore.commands.skill.seed.find_workspace", return_value=ws),
        patch("botcore.commands.skill.seed.discover_available_skills", return_value=available),
    ):
        return await skill_seed(**kwargs)


def test_rename_targets_are_current_bundled_skills() -> None:
    """Every retired name resolves to a bundled skill and none is still bundled."""
    bundled = discover_available_skills()

    assert not set(SKILL_RENAMES) & set(bundled)
    assert {resolve_rename(old) for old in SKILL_RENAMES} <= set(bundled)
    assert resolve_rename("manage-documentation") == "docs-manager"
    assert resolve_rename("docs-manager") is None
    # Skills merged into another resolve, through any earlier name, to the merge target.
    for old_name in ("review", "do-review"):
        assert resolve_rename(old_name) == "code-reviewer"
    for old_name in (
        "docs-update",
        "do-documentation-update",
        "content-humanizer",
        "humanize-content",
    ):
        assert resolve_rename(old_name) == "docs-manager"


async def test_seed_migrates_two_merged_skills_into_one(tmp_path: Path) -> None:
    """Both managed skills merged into docs-manager go, and docs-manager is seeded once."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "docs-update", "1.0.0", source="botcore")
    _make_source_skill(skills_dir, "content-humanizer", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["migrated"] == [
        {"from": "content-humanizer", "to": "docs-manager"},
        {"from": "docs-update", "to": "docs-manager"},
    ]
    assert data["seeded"] == ["docs-manager"]
    assert not (skills_dir / "docs-update").exists()
    assert not (skills_dir / "content-humanizer").exists()


async def test_seed_migrates_botcore_owned_renamed_skill(tmp_path: Path) -> None:
    """A botcore-owned skill under its old name is replaced by the new name."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "manage-documentation", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["migrated"] == [{"from": "manage-documentation", "to": "docs-manager"}]
    assert data["seeded"] == ["docs-manager"]
    assert data["renamed_locally_owned"] == []
    assert not (skills_dir / "manage-documentation").exists()
    new_skill = read_skill_manifest(skills_dir / "docs-manager")
    assert new_skill.source == "botcore"
    assert new_skill.version == "2.0.0"


async def test_seed_migration_dry_run_writes_nothing(tmp_path: Path) -> None:
    """Dry run reports the migration but leaves the old skill in place."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "manage-documentation", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"), dry_run=True)

    data = assert_success(result)
    assert data["migrated"] == [{"from": "manage-documentation", "to": "docs-manager"}]
    assert data["seeded"] == ["docs-manager"]
    assert (skills_dir / "manage-documentation").exists()
    assert not (skills_dir / "docs-manager").exists()


async def test_seed_migration_removes_existing_duplicate(tmp_path: Path) -> None:
    """A project already seeded with both names loses the old botcore-owned copy."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "manage-documentation", "1.0.0", source="botcore")
    _make_source_skill(skills_dir, "docs-manager", "2.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["migrated"] == [{"from": "manage-documentation", "to": "docs-manager"}]
    assert data["seeded"] == []
    assert not (skills_dir / "manage-documentation").exists()
    assert (skills_dir / "docs-manager").exists()


@pytest.mark.parametrize("owner", [None, "local", "custom-plugin"])
async def test_seed_keeps_locally_owned_renamed_skill(tmp_path: Path, owner: str | None) -> None:
    """A renamed skill botcore doesn't own is left alone and reported, not duplicated."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    old_skill = _make_source_skill(skills_dir, "do-review", "0.3.5", source=owner)
    original = (old_skill / "SKILL.md").read_text(encoding="utf-8")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "code-reviewer", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "code-reviewer"), update=True)

    data = assert_success(result)
    assert data["migrated"] == []
    assert data["seeded"] == []
    assert (old_skill / "SKILL.md").read_text(encoding="utf-8") == original
    assert not (skills_dir / "code-reviewer").exists()

    [entry] = data["renamed_locally_owned"]
    assert entry["name"] == "do-review"
    assert entry["renamed_to"] == "code-reviewer"
    assert entry["owner"] == owner
    assert ".claude/skills/do-review" in entry["suggestion"]
    if owner is None:
        assert "skill_adopt('code-reviewer')" in entry["suggestion"]
    else:
        assert "skill_adopt" not in entry["suggestion"]
        assert f"source: {owner}" in entry["suggestion"]
    assert {
        "name": "code-reviewer",
        "reason": "renamed from 'do-review', which is locally owned",
    } in (data["skipped"])


async def test_seed_leaves_renamed_skill_when_new_name_filtered(tmp_path: Path) -> None:
    """If config skips the new name, the old botcore-owned skill is not removed."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\nskip = ['docs-manager']\n",
        encoding="utf-8",
    )
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "manage-documentation", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["migrated"] == []
    assert (skills_dir / "manage-documentation").exists()
    assert not (skills_dir / "docs-manager").exists()


async def test_seed_ignores_old_name_still_shipped_by_a_source(tmp_path: Path) -> None:
    """An old name that a plugin still ships is a live skill, not a rename."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "do-review", "1.0.0", source="my-plugin")

    botcore_dir = tmp_path / "botcore"
    _make_source_skill(botcore_dir, "code-reviewer", "2.0.0")
    plugin_dir = tmp_path / "my-plugin"
    _make_source_skill(plugin_dir, "do-review", "1.0.0")
    available = {
        **_discovered(botcore_dir, "code-reviewer"),
        **_discovered(plugin_dir, "do-review", source="my-plugin"),
    }

    result = await _seed(ws, available)

    data = assert_success(result)
    assert data["renamed_locally_owned"] == []
    assert data["migrated"] == []
    assert data["seeded"] == ["code-reviewer"]
    assert (skills_dir / "do-review").exists()


async def test_seed_migration_removes_agent_mirror(tmp_path: Path) -> None:
    """With agent_skills on, the old name's botcore-owned mirror is removed too."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\nagent_skills = true\n",
        encoding="utf-8",
    )
    _make_source_skill(ws / ".claude" / "skills", "manage-documentation", "1.0.0", source="botcore")
    agent_dir = ws / ".agent" / "skills"
    _make_source_skill(agent_dir, "manage-documentation", "1.0.0", source="botcore")
    _make_source_skill(agent_dir, "manage-git", "1.0.0")  # unowned mirror: left alone

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["agent_mirrored"] == 1
    assert not (agent_dir / "manage-documentation").exists()
    assert (agent_dir / "docs-manager").exists()
    assert (agent_dir / "manage-git").exists()


async def test_seed_keeps_locally_owned_old_name_when_new_name_present(tmp_path: Path) -> None:
    """With both names installed, a locally owned old name is reported and left alone."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "do-review", "0.3.5")
    _make_source_skill(skills_dir, "code-reviewer", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "code-reviewer", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "code-reviewer"), update=True)

    data = assert_success(result)
    assert [e["name"] for e in data["renamed_locally_owned"]] == ["do-review"]
    assert data["updated"] == ["code-reviewer"]
    assert (skills_dir / "do-review").exists()


async def test_seed_migrates_include_filtered_new_name(tmp_path: Path) -> None:
    """An include list naming the new skill still migrates the old botcore-owned one."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\ninclude = ['docs-manager']\n",
        encoding="utf-8",
    )
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "manage-documentation", "1.0.0", source="botcore")
    _make_source_skill(skills_dir, "review-code", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")
    _make_source_skill(source_dir, "code-reviewer", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager", "code-reviewer"))

    data = assert_success(result)
    assert data["migrated"] == [{"from": "manage-documentation", "to": "docs-manager"}]
    assert (skills_dir / "review-code").exists()


async def test_seed_migration_unlinks_symlinked_old_skill(tmp_path: Path) -> None:
    """A symlinked old-name skill loses only the link; the link target is untouched."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    skills_dir.mkdir(parents=True)
    shared = _make_source_skill(tmp_path / "shared", "manage-documentation", source="botcore")
    (skills_dir / "manage-documentation").symlink_to(shared, target_is_directory=True)

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["migrated"] == [{"from": "manage-documentation", "to": "docs-manager"}]
    assert not (skills_dir / "manage-documentation").exists()
    assert (shared / "SKILL.md").exists()
    assert (skills_dir / "docs-manager").exists()


# ── Retired skills (no replacement) ─────────────────────────────────────────


def test_retired_skills_are_neither_bundled_nor_renamed() -> None:
    """A retired name is not shipped, not a rename source and not a rename target."""
    bundled = discover_available_skills()

    assert not RETIRED_SKILLS & set(bundled)
    assert not RETIRED_SKILLS & set(SKILL_RENAMES)
    assert not RETIRED_SKILLS & set(SKILL_RENAMES.values())
    assert {"commit", "do-commit", "write-tests", "accessibility-learn"} <= RETIRED_SKILLS


@pytest.mark.parametrize("dry_run", [False, True])
async def test_seed_removes_botcore_owned_retired_skills(tmp_path: Path, dry_run: bool) -> None:
    """Managed copies of retired skills, under current or earlier names, are removed."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        "\n\n[tool.botcore.skills]\nagent_skills = true\n",
        encoding="utf-8",
    )
    skills_dir = ws / ".claude" / "skills"
    agent_dir = ws / ".agent" / "skills"
    for base in (skills_dir, agent_dir):
        _make_source_skill(base, "git-manager", "1.0.0", source="botcore")
        _make_source_skill(base, "write-tests", "0.3.5", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"), dry_run=dry_run)

    data = assert_success(result)
    assert data["retired"] == ["git-manager", "write-tests"]
    assert data["retired_locally_owned"] == []
    for base in (skills_dir, agent_dir):
        for name in ("git-manager", "write-tests"):
            assert (base / name).exists() is dry_run


@pytest.mark.parametrize("owner", [None, "local"])
async def test_seed_keeps_locally_owned_retired_skill(tmp_path: Path, owner: str | None) -> None:
    """A retired skill botcore doesn't own is left in place and reported."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    kept = _make_source_skill(skills_dir, "do-commit", "0.3.5", source=owner)
    original = (kept / "SKILL.md").read_text(encoding="utf-8")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"), update=True)

    data = assert_success(result)
    assert data["retired"] == []
    [entry] = data["retired_locally_owned"]
    assert entry["name"] == "do-commit"
    assert entry["owner"] == owner
    if owner is None:
        assert "delete .claude/skills/do-commit" in entry["suggestion"]
        assert "skill_adopt('do-commit')" in entry["suggestion"]
    else:
        # Another owner's skill is never offered for deletion.
        assert "delete" not in entry["suggestion"].lower()
        assert f"source: {owner}" in entry["suggestion"]
    assert (kept / "SKILL.md").read_text(encoding="utf-8") == original


async def test_seed_keeps_retired_name_another_source_ships(tmp_path: Path) -> None:
    """A name botcore retired but a plugin still ships belongs to that plugin."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "git-manager", "1.0.0", source="botcore")

    plugin_dir = tmp_path / "plugin"
    _make_source_skill(plugin_dir, "git-manager", "2.0.0")

    result = await _seed(ws, _discovered(plugin_dir, "git-manager", source="my-plugin"))

    data = assert_success(result)
    assert data["retired"] == []
    assert data["retired_locally_owned"] == []
    assert (skills_dir / "git-manager").exists()


@pytest.mark.parametrize(
    "config",
    [
        "skip = ['git-manager']",
        "include = ['git-manager', 'docs-manager']",
        "include = ['docs-manager']",
    ],
)
async def test_seed_keeps_retired_skill_the_config_names(tmp_path: Path, config: str) -> None:
    """A skip, or any include list, keeps seed from removing a botcore-owned retired copy."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        f"[project]\nname = 'test'\nversion = '0.1.0'\n\n[tool.botcore.skills]\n{config}\n",
        encoding="utf-8",
    )
    skills_dir = ws / ".claude" / "skills"
    _make_source_skill(skills_dir, "git-manager", "1.0.0", source="botcore")

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    data = assert_success(result)
    assert data["retired"] == []
    [entry] = data["retired_locally_owned"]
    assert entry["owner"] == "botcore"
    assert "include/skip keeps skill-seed" in entry["suggestion"]
    assert (skills_dir / "git-manager").exists()


async def test_seed_unlinks_symlinked_retired_skill(tmp_path: Path) -> None:
    """A symlinked retired skill loses only the link; the shared target is untouched."""
    ws = _setup_workspace(tmp_path)
    skills_dir = ws / ".claude" / "skills"
    skills_dir.mkdir(parents=True)
    shared = _make_source_skill(tmp_path / "shared", "write-tests", source="botcore")
    (skills_dir / "write-tests").symlink_to(shared, target_is_directory=True)

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"))

    assert assert_success(result)["retired"] == ["write-tests"]
    assert not (skills_dir / "write-tests").exists()
    assert (shared / "SKILL.md").exists()


@pytest.mark.parametrize(
    ("config", "dry_run", "removed"),
    [
        ("", False, True),
        ("", True, False),
        ("skip = ['write-tests']", False, False),
        ("include = ['docs-manager']", False, False),
    ],
)
async def test_seed_stale_retired_mirror(
    tmp_path: Path, config: str, dry_run: bool, removed: bool
) -> None:
    """A managed retired mirror goes even without its primary, unless config or dry run keeps it."""
    ws = _setup_workspace(tmp_path)
    (tmp_path / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'"
        f"\n\n[tool.botcore.skills]\nagent_skills = true\n{config}\n",
        encoding="utf-8",
    )
    agent_dir = ws / ".agent" / "skills"
    _make_source_skill(agent_dir, "write-tests", "0.3.5", source="botcore")
    _make_source_skill(agent_dir, "manage-git", "0.3.5")  # unowned mirror: left alone

    source_dir = tmp_path / "source"
    _make_source_skill(source_dir, "docs-manager", "2.0.0")

    result = await _seed(ws, _discovered(source_dir, "docs-manager"), dry_run=dry_run)

    assert assert_success(result)["retired"] == []
    assert (agent_dir / "write-tests").exists() is not removed
    assert (agent_dir / "manage-git").exists()


async def test_skill_seed_update_handles_symlinked_skill_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """lushly-dev/afd#6034: skill_seed(update=True) unlinks symlinked skill dirs (and
    symlinked .agent/skills mirrors) without touching the link target."""
    from botcore.commands.skill import seed

    ws = tmp_path / "ws"
    (ws / ".git").mkdir(parents=True)
    (ws / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'\n\n"
        "[tool.botcore.skills]\nagent_skills = true\n",
        encoding="utf-8",
    )
    shared = tmp_path / "shared" / "demo"
    shared.mkdir(parents=True)
    (shared / "SKILL.md").write_text(
        "---\nname: demo\ndescription: v1\nmetadata:\n"
        "  source: custom\n  version: 1.0.0\n---\n# v1\n",
        encoding="utf-8",
    )

    installed = ws / ".claude" / "skills" / "demo"
    installed.parent.mkdir(parents=True)
    installed.symlink_to(shared, target_is_directory=True)

    mirror = ws / ".agent" / "skills" / "demo"
    mirror.parent.mkdir(parents=True)
    mirror.symlink_to(shared, target_is_directory=True)

    plugin_dir = tmp_path / "custom" / "skills"
    (plugin_dir / "demo").mkdir(parents=True)
    (plugin_dir / "demo" / "SKILL.md").write_text(
        "---\nname: demo\ndescription: v2\nmetadata:\n  version: 2.0.0\n---\n# v2\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(seed, "find_workspace", lambda _p=None: ws)
    res = await seed.skill_seed(update=True, plugin_dirs=[plugin_dir])
    assert res.success, res
    assert not installed.is_symlink()
    assert not mirror.is_symlink()
    assert "# v2" in (installed / "SKILL.md").read_text(encoding="utf-8")
    assert "# v2" in (mirror / "SKILL.md").read_text(encoding="utf-8")
    assert "v1" in (shared / "SKILL.md").read_text(encoding="utf-8")


async def test_skill_seed_handles_broken_symlink_in_target_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """lushly-dev/afd#6034: seeding over a broken symlink removes the link and writes the copy."""
    from botcore.commands.skill import seed

    ws = tmp_path / "ws"
    (ws / ".git").mkdir(parents=True)
    installed = ws / ".claude" / "skills" / "demo"
    installed.parent.mkdir(parents=True)
    installed.symlink_to(tmp_path / "does-not-exist", target_is_directory=True)

    plugin_dir = tmp_path / "custom" / "skills"
    (plugin_dir / "demo").mkdir(parents=True)
    (plugin_dir / "demo" / "SKILL.md").write_text(
        "---\nname: demo\ndescription: v2\nmetadata:\n  version: 2.0.0\n---\n# v2\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(seed, "find_workspace", lambda _p=None: ws)
    res = await seed.skill_seed(update=False, plugin_dirs=[plugin_dir])
    assert res.success, res
    assert not installed.is_symlink()
    assert "# v2" in (installed / "SKILL.md").read_text(encoding="utf-8")


async def test_skill_seed_skips_mirror_when_agent_skills_matches_skills_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """lushly-dev/afd#6034: when .agent/skills symlinks to .claude/skills (or source_dir is
    already .agent/skills), mirroring skips self-copy instead of deleting the seeded skill."""
    from botcore.commands.skill import seed

    plugin_dir = tmp_path / "custom" / "skills"
    (plugin_dir / "demo").mkdir(parents=True)
    (plugin_dir / "demo" / "SKILL.md").write_text(
        "---\nname: demo\ndescription: v2\nmetadata:\n  version: 2.0.0\n---\n# v2\n",
        encoding="utf-8",
    )

    # Case 1: .agent/skills is a symlink pointing to .claude/skills
    ws1 = tmp_path / "ws-linked"
    (ws1 / ".git").mkdir(parents=True)
    (ws1 / ".claude" / "skills").mkdir(parents=True)
    (ws1 / ".agent").mkdir(parents=True)
    (ws1 / ".agent" / "skills").symlink_to(ws1 / ".claude" / "skills", target_is_directory=True)
    (ws1 / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'\n\n"
        "[tool.botcore.skills]\nagent_skills = true\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(seed, "find_workspace", lambda _p=None: ws1)
    crashed1 = False
    try:
        res1 = await seed.skill_seed(update=True, plugin_dirs=[plugin_dir])
    except OSError:
        crashed1 = True
        res1 = None
    assert not crashed1 and res1 is not None and res1.success, res1
    assert "# v2" in (ws1 / ".claude" / "skills" / "demo" / "SKILL.md").read_text(encoding="utf-8")

    # Case 2: source_dir = ".agent/skills" with agent_skills = true
    ws2 = tmp_path / "ws-same"
    (ws2 / ".git").mkdir(parents=True)
    (ws2 / "pyproject.toml").write_text(
        "[project]\nname = 'test'\nversion = '0.1.0'\n\n"
        '[tool.botcore.skills]\nsource_dir = ".agent/skills"\nagent_skills = true\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(seed, "find_workspace", lambda _p=None: ws2)
    crashed2 = False
    try:
        res2 = await seed.skill_seed(update=True, plugin_dirs=[plugin_dir])
    except OSError:
        crashed2 = True
        res2 = None
    assert not crashed2 and res2 is not None and res2.success, res2
    assert "# v2" in (ws2 / ".agent" / "skills" / "demo" / "SKILL.md").read_text(encoding="utf-8")


def test_remove_skill_dir_handles_windows_reparse_point_junction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """lushly-dev/afd#6034: on Windows, a directory junction (reparse point with
    is_symlink() == False) is removed via rmdir without calling shutil.rmtree."""
    import sys
    from types import SimpleNamespace

    from botcore.commands.skill import seed

    junction = tmp_path / "junction-skill"
    junction.mkdir()
    real_lstat = Path.lstat
    removed_with_rmdir: list[Path] = []
    called_rmtree: list[Path] = []

    def fake_lstat(self: Path):
        real = real_lstat(self)
        if self == junction:
            return SimpleNamespace(st_mode=real.st_mode, st_file_attributes=0x400)
        return real

    def fake_rmdir(self: Path) -> None:
        removed_with_rmdir.append(self)

    def fake_rmtree(path: Path) -> None:
        called_rmtree.append(path)

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(Path, "lstat", fake_lstat)
    monkeypatch.setattr(Path, "rmdir", fake_rmdir)
    monkeypatch.setattr(seed.shutil, "rmtree", fake_rmtree)

    seed._remove_skill_dir(junction)
    assert removed_with_rmdir == [junction]
    assert called_rmtree == []
