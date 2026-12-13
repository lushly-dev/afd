"""Alfred consumes the shared profile checker without reimplementing projections."""

import json
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest

from alfred.host import build_alfred_host

REPO_ROOT = Path(__file__).resolve().parents[2]


async def test_actual_profile_list_status_lint_recognize_owned_legacy_names():
    manifest = json.loads((REPO_ROOT / "skills/exports.json").read_text())
    profile = manifest["profiles"]["afd"]
    expected = len(profile["projections"]) + len(profile["overrides"]) + len(profile["local"])
    host = build_alfred_host(REPO_ROOT, target="worktree", profile="trusted-local")
    listed = await host.execute("skill_list")
    assert listed.success, listed.error
    assert listed.data["installed_count"] == expected
    aliases = {entry["canonical"] for entry in profile["projections"] + profile["overrides"]}
    assert all(entry["installed"] for entry in listed.data["available"] if entry["name"] in aliases)
    status = await host.direct_client().call("skill_status")
    assert status.success, status.error
    assert len(status.data["skills"]) == expected
    assert all(entry["status"] in ("ok", "owned-local") for entry in status.data["skills"])
    lint = await host.execute("skill_lint")
    assert lint.success, lint.error
    assert lint.metadata.quality["status"] == "passed"
    assert lint.data["profile"]["changed"] == []


async def test_profile_inspection_rejects_before_subprocess():
    host = build_alfred_host(REPO_ROOT, target="worktree")
    with patch("asyncio.create_subprocess_exec") as spawn:
        for command in ("skill_list", "skill_status", "skill_lint"):
            result = await host.execute(command)
            assert result.error.code == "EFFECT_DENIED"
    spawn.assert_not_called()


async def test_external_skill_inspection_keeps_native_behavior(tmp_path):
    (tmp_path / "pyproject.toml").write_text('[project]\nname="external"\nversion="0.1.0"')
    host = build_alfred_host(tmp_path)
    with patch("asyncio.create_subprocess_exec") as spawn:
        result = await host.execute("skill_list")
    assert result.success and "profile" not in result.data
    spawn.assert_not_called()


@pytest.fixture
def drifted_profile(tmp_path):
    # Copy the shared checker inputs; all managed checks remain read-only.
    manifest = json.loads((REPO_ROOT / "skills/exports.json").read_text())
    canonical_raw = manifest["canonical"]
    canonical_roots = (
        [entry["root"] for entry in canonical_raw]
        if isinstance(canonical_raw, list)
        else [canonical_raw["root"]]
    )
    for relative in ("skills", ".claude/skills", *canonical_roots):
        shutil.copytree(REPO_ROOT / relative, tmp_path / relative)
    canonical_scripts = [item["source"] for item in manifest.get("canonicalScripts", [])]
    for relative in (
        "scripts/skill-profiles.mjs",
        "spec/VERSION",
        "packages/core/src/index.ts",
        *canonical_scripts,
    ):
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO_ROOT / relative, target)
    (tmp_path / ".agents").mkdir()
    (tmp_path / ".agents/skills").symlink_to("../.claude/skills")
    name = manifest["profiles"]["afd"]["projections"][0]["name"]
    projection = tmp_path / ".claude/skills" / name / "SKILL.md"
    projection.write_text(projection.read_text() + "\nDisposable drift\n")
    return tmp_path, projection


async def test_profile_drift_is_evidence_and_never_a_passing_lint(drifted_profile):
    root, projection = drifted_profile
    before = projection.read_bytes()
    host = build_alfred_host(root, target="worktree", profile="trusted-local")
    status = await host.execute("skill_status")
    assert status.success
    assert status.data["summary"]["stale"] == 1
    lint = await host.execute("skill_lint")
    assert lint.success and lint.metadata.quality["status"] == "failed"
    assert lint.data["profile"]["changed"] == [projection.relative_to(root).as_posix()]
    assert projection.read_bytes() == before


async def test_profile_list_resolves_botcore_overrides_and_non_botcore_projections(tmp_path):
    manifest = json.loads((REPO_ROOT / "skills/exports.json").read_text())
    canonical_raw = manifest["canonical"]
    canonical_roots = (
        [entry["root"] for entry in canonical_raw]
        if isinstance(canonical_raw, list)
        else [canonical_raw["root"]]
    )
    for relative in ("skills", ".claude/skills", *canonical_roots):
        shutil.copytree(REPO_ROOT / relative, tmp_path / relative)
    canonical_scripts = [item["source"] for item in manifest.get("canonicalScripts", [])]
    for relative in (
        "scripts/skill-profiles.mjs",
        "spec/VERSION",
        "packages/core/src/index.ts",
        *canonical_scripts,
    ):
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO_ROOT / relative, target)
    (tmp_path / ".agents").mkdir()
    (tmp_path / ".agents/skills").symlink_to("../.claude/skills")

    # Omit explicit `owner` on the unique `umbel` projection AND convert one renamed Botcore
    # projection into an AFD-owned override (`owner: "afd"`) to verify Alfred still resolves its
    # canonical owner to `"botcore"` and marks it installed in `available`.
    profile = manifest["profiles"]["afd"]
    for proj in profile["projections"]:
        if proj["name"] == "build-umbel-plugins":
            proj.pop("owner", None)
    botcore_proj = next(
        proj
        for proj in profile["projections"]
        if proj.get("owner", "botcore") == "botcore" and proj["name"] != proj["canonical"]
    )
    profile["projections"].remove(botcore_proj)
    profile["overrides"].append(
        {
            "name": botcore_proj["name"],
            "canonical": botcore_proj["canonical"],
            "owner": "afd",
        }
    )
    override_md = tmp_path / ".claude/skills" / botcore_proj["name"] / "SKILL.md"
    override_md.write_text(
        f"---\nname: {botcore_proj['name']}\ndescription: Override.\nmetadata:\n  source: afd\n---\n\n# Override\n"
    )
    (tmp_path / "skills/exports.json").write_text(json.dumps(manifest, indent=2) + "\n")

    host = build_alfred_host(tmp_path, target="worktree", profile="trusted-local")
    listed = await host.execute("skill_list")
    assert listed.success, listed.error
    entries_by_name = {entry["name"]: entry for entry in listed.data["profile"]["entries"]}
    assert entries_by_name["build-umbel-plugins"]["canonical_owner"] == "umbel"
    assert entries_by_name[botcore_proj["name"]]["canonical_owner"] == "botcore"
    available_by_name = {entry["name"]: entry for entry in listed.data["available"]}
    assert available_by_name[botcore_proj["canonical"]]["installed"]

    # When only Umbel's projection of a skill name matching an uninstalled Botcore bundled skill is
    # installed in `.claude/skills/<name>`, Alfred must report the Botcore skill as NOT installed.
    shared_name = botcore_proj["canonical"]
    # Remove the Botcore override so the Botcore canonical skill is no longer installed.
    profile["overrides"] = [e for e in profile["overrides"] if e["name"] != botcore_proj["name"]]
    shutil.rmtree(tmp_path / ".claude/skills" / botcore_proj["name"])
    # Add an Umbel canonical skill with the same name and project it under that exact name.
    umbel_source = next(entry for entry in manifest["canonical"] if entry["owner"] == "umbel")
    umbel_source["skills"].append(shared_name)
    umbel_shared_dir = tmp_path / umbel_source["root"] / shared_name
    umbel_shared_dir.mkdir(parents=True)
    umbel_skill_md = (
        f"---\nname: {shared_name}\ndescription: Umbel shared skill.\n"
        f"metadata:\n  source: umbel\n---\n\n# Umbel shared\n"
    )
    (umbel_shared_dir / "SKILL.md").write_text(umbel_skill_md)
    profile["projections"].append({"name": shared_name, "canonical": shared_name, "owner": "umbel"})
    (tmp_path / "skills/exports.json").write_text(json.dumps(manifest, indent=2) + "\n")
    # Write the projected copy into `.claude/skills/<shared_name>`.
    projected_dir = tmp_path / ".claude/skills" / shared_name
    projected_dir.mkdir(parents=True)
    (projected_dir / "SKILL.md").write_text(
        umbel_skill_md.replace(
            "\n# Umbel shared\n",
            f"\n<!-- Generated from skills/exports.json; edit the canonical {shared_name} skill. -->\n\n# Umbel shared\n",
        )
    )

    listed_shared = await host.execute("skill_list")
    assert listed_shared.success, listed_shared.error
    available_shared = {entry["name"]: entry for entry in listed_shared.data["available"]}
    assert available_shared[shared_name]["installed"] is False
