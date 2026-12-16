"""The repository adapter: AFD's block, and what the schema accepts and refuses."""

from __future__ import annotations

import pytest
from botcore.config import load_config
from conftest import REPO_ROOT
from pydantic import ValidationError

from botcore_factory import FactoryPlugin
from botcore_factory.adapter import FactoryConfig, matches


def test_afd_s_botcore_toml_states_its_labels_cheap_checks_and_gates():
    config = load_config(workspace=REPO_ROOT, discovered_plugins={"factory": FactoryPlugin()})
    adapter = config.plugins["factory"]
    assert isinstance(adapter, FactoryConfig)
    assert adapter.labels == ".github/labels.json"
    assert (REPO_ROOT / adapter.labels).is_file()
    assert [stage.name for stage in adapter.prequeue] == [
        "lint",
        "typecheck",
        "portability",
        "file-size",
    ]
    for stage in adapter.prequeue:
        script = next((part for part in stage.run if part.startswith("scripts/")), None)
        assert script is None or (REPO_ROOT / script).is_file(), script
    assert matches("scripts/check-file-size.mjs", adapter.gate_paths)
    assert matches(".github/workflows/ci.yml", adapter.gate_paths)
    assert not matches("packages/core/src/index.ts", adapter.gate_paths)
    # One retry of a failed suite, reported as a flake (lushly-dev/afd#2997).
    assert adapter.validate_command == ["pnpm", "verify", "--keep-going", "--retry-failed"]
    assert (REPO_ROOT / "scripts/verify-steps.mjs").is_file()
    assert matches("scripts/verify-steps.mjs", adapter.gate_paths)
    assert matches("scripts/verify-steps.mjs", adapter.shared_paths)
    assert (adapter.required_check, adapter.coverage) == ("ci-ok", ["pnpm", "check:all"])
    assert (REPO_ROOT / "scripts/verify-record.mjs").is_file()  # What pre-push accepts.
    # The lane reads each head's review from the factory gateway, not the branch (G2).
    assert (adapter.review_source, adapter.review_evidence) == ("gateway", None)
    assert adapter.checks_reviews
    assert adapter.test_changes == [
        "node",
        "scripts/report-test-changes.mjs",
        "--root",
        "{worktree}",
        "--base",
        "{base}",
        "--head",
        "{head}",
        "--json",
    ]
    assert (REPO_ROOT / "scripts/report-test-changes.mjs").is_file()
    # Every imported unit's records, including Health and its pin, are merged (#1410, #1472),
    # and generated parity/spec-registry tables are regenerated (#3084).
    [records, tables] = adapter.regenerate
    assert records.name == "provenance"
    assert records.run == ["node", "scripts/provenance-merge.mjs", "--only-own"]
    assert (REPO_ROOT / "scripts/provenance-merge.mjs").is_file()
    for unit in REPO_ROOT.glob("*/*/provenance/*.json"):
        assert matches(unit.relative_to(REPO_ROOT).as_posix(), records.paths), unit
    assert matches("endpoints/health/provenance/provenance.json", records.paths)
    assert matches("endpoints/health/tests/test_provenance.py", records.paths)
    assert not matches("endpoints/health/src/lushly_health/core.py", records.paths)
    assert matches("endpoints/botcore/src/botcore/provenance/adaptations.json", records.paths)
    # Botcore keeps a file per recorded path, provenance/adaptations/<path>.json (#4787).
    for row in REPO_ROOT.glob("endpoints/botcore/provenance/adaptations/**/*.json"):
        assert matches(row.relative_to(REPO_ROOT).as_posix(), records.paths), row
    assert matches(
        "endpoints/botcore/provenance/adaptations/src/botcore/host.py.json", records.paths
    )
    assert not matches("endpoints/botcore/src/botcore/server.py", records.paths)
    assert tables.name == "generated-tables"
    assert tables.run == ["node", "scripts/generated-tables-merge.mjs", "--only-own"]
    assert (REPO_ROOT / "scripts/generated-tables-merge.mjs").is_file()
    assert matches("docs/language-parity.md", tables.paths)
    assert matches("spec/example.md", tables.paths)
    assert not matches("spec/capabilities/example.json", tables.paths)
    assert any(p.startswith("spec/") and p.endswith("registry.md") for p in tables.paths)
    assert matches("scripts/provenance-merge.mjs", adapter.gate_paths)
    assert matches("scripts/generated-tables-merge.mjs", adapter.gate_paths)
    assert matches("scripts/release/provenance.mjs", adapter.gate_paths)
    assert matches("scripts/maturity.mjs", adapter.gate_paths)
    assert not matches("scripts/maturity.mjs", adapter.unshared_gate_paths)
    lane_pkg = "endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_advance.py"
    assert matches(lane_pkg, adapter.gate_paths)
    assert matches(lane_pkg, adapter.unshared_gate_paths)
    assert not matches(lane_pkg, adapter.shared_paths)
    assert matches("endpoints/botcore/plugins/botcore-factory/uv.lock", adapter.shared_paths)
    assert adapter.slot_clean_paths == ["foundations/specimen/host/target"]


def test_a_repair_may_not_open_a_major_window_or_unhook_its_rule():
    config = load_config(workspace=REPO_ROOT, discovered_plugins={"factory": FactoryPlugin()})
    gate_paths = config.plugins["factory"].gate_paths
    # The window file, the rule that reads it, the script that runs the rule in the check, and the
    # inventory whose initialVersion is the baseline major of a unit with no lastMajor, and the
    # track rule that makes a breaking entry a major from 1.0. Then the scoped major records and
    # their approved scope, the ci-ok binding of a record to its pull request, and the version hold
    # and publication guard the version, plan and publish steps read (#5308).
    for path in (
        "scripts/release/major-windows.json",
        "scripts/release/major-windows.mjs",
        "scripts/release-track.mjs",
        "scripts/release/inventory.json",
        "scripts/release/tracks.mjs",
        "scripts/release/scoped-majors.json",
        "scripts/release/scoped-majors.mjs",
        "scripts/release/scoped-scope.mjs",
        "scripts/scoped-major-binding.mjs",
        "scripts/release/binding-wiring.mjs",
        "scripts/ci/check-workflow-yaml.mjs",
        "scripts/release/control.mjs",
        "scripts/release-version-pr.mjs",
        "scripts/release-operations/version.mjs",
        "scripts/release-control.mjs",
        "scripts/release-operations/publish.mjs",
    ):
        assert matches(path, gate_paths), path


@pytest.mark.parametrize(
    "path,expected",
    [
        ("scripts/check-file-size.mjs", True),
        ("scripts/affected.mjs", True),
        ("scripts/affected/suites.mjs", True),  # A matched directory covers its files.
        (".github/workflows/a/b.yml", True),
        ("package.json", True),
        ("packages/core/package.json", False),
        ("scripts/checker.mjs", False),
    ],
)
def test_gate_globs(path, expected):
    globs = ["scripts/check-*.mjs", "scripts/affected*", ".github/workflows/**", "package.json"]
    assert matches(path, globs) is expected


def test_every_key_of_the_proposal_parses():
    config = FactoryConfig(
        labels=".github/labels.json",
        validate=["pnpm", "verify"],
        prequeue=[
            {"name": "lint", "run": ["pnpm", "lint"]},
            {"name": "file-size", "run": ["node", "scripts/check-file-size.mjs"]},
        ],
        coverage=["pnpm", "check:all"],
        install=["pnpm", "install", "--frozen-lockfile"],
        required_check="ci-ok",
        gate_paths=["lefthook.yml", ".github/workflows/**"],
        review_evidence=["node", "scripts/verify-record.mjs"],
        test_changes=["node", "scripts/report-test-changes.mjs", "--json"],
        receipt=["pnpm", "verify", "--verify"],
        ui_paths=["site/**"],
        screens=["node", "capture.mjs"],
        preview=["node", "preview.mjs"],
        ignore_branches=["changeset-release/*"],
        slot_clean_paths=[
            "foundations\\specimen\\host\\target\\",
            "./foundations/specimen/host/target",
        ],
        measure_paths=["endpoints/botcore/plugins/botcore-factory/**"],
        trend_issue=1098,
        base_branch="develop",
    )
    assert config.validate_command == ["pnpm", "verify"]
    assert config.prequeue[1].name == "file-size"
    assert config.base_branch == "develop" and FactoryConfig().base_branch == "main"
    assert config.prequeue[1].run == ["node", "scripts/check-file-size.mjs"]
    assert config.slot_clean_paths == ["foundations/specimen/host/target"]


@pytest.mark.parametrize(
    "settings,message",
    [
        ({"validate": "pnpm verify"}, "list"),
        ({"validate": []}, "argument list"),
        ({"test_changes": "node report.mjs"}, "list"),
        ({"test_changes": []}, "argument list"),
        ({"prequeue": [{"name": "lint", "run": ["pnpm", ""]}]}, "argument list"),
        ({"prequeue": [["pnpm", "lint"]]}, "Stage"),
        ({"prequeue": [{"name": "Lint!", "run": ["x"]}]}, "pattern"),
        ({"prequeue": [{"name": "a", "run": ["x"]}, {"name": "a", "run": ["y"]}]}, "unique"),
        (
            {
                "regenerate": [
                    {"name": "dup", "paths": ["a.md"], "run": ["x"]},
                    {"name": "dup", "paths": ["b.md"], "run": ["y"]},
                ]
            },
            "unique",
        ),
        ({"labels": "/etc/labels.json"}, "inside the repository"),
        ({"labels": "../labels.json"}, "inside the repository"),
        ({"labels": "C:/labels.json"}, "inside the repository"),
        ({"major_windows": "../major-windows.json"}, "inside the repository"),
        ({"gate_paths": [" "]}, "non-empty"),
        ({"unshared_gate_paths": [" "]}, "non-empty"),
        ({"slot_clean_paths": [""]}, "non-empty"),
        ({"slot_clean_paths": ["/etc/target"]}, "inside the repository"),
        ({"slot_clean_paths": ["../target"]}, "inside the repository"),
        ({"slot_clean_paths": ["C:/target"]}, "inside the repository"),
        ({"slot_clean_paths": ["."]}, "not its root"),
        ({"slot_clean_paths": ["./"]}, "not its root"),
        ({"slot_clean_paths": [".git"]}, r"\.git"),
        ({"slot_clean_paths": [".GIT"]}, r"\.git"),
        ({"slot_clean_paths": ["foo/.Git/objects"]}, r"\.git"),
        ({"slot_clean_paths": [".git."]}, r"\.git"),
        ({"slot_clean_paths": ["foo/.git "]}, r"\.git"),
        ({"slot_clean_paths": ["foo/.git/objects"]}, r"\.git"),
        ({"slot_clean_paths": ["foundations/specimen\x00/target"]}, "NUL"),
        ({"slot_clean_paths": ["foundations/specimen/**/target"]}, "not globs"),
        ({"trusted_authors": "/etc/trusted-authors.json"}, "inside the repository"),
        ({"trusted_authors": "../trusted-authors.json"}, "inside the repository"),
        ({"trend_issue": 0}, "greater than 0"),
        ({"base_branch": "main; rm -rf"}, "pattern"),
        ({"unknown": True}, "Extra inputs"),
    ],
)
def test_the_schema_refuses_shell_strings_escapes_and_unknown_keys(settings, message):
    with pytest.raises(ValidationError, match=message):
        FactoryConfig(**settings)


def test_the_plugin_takes_its_validated_config():
    plugin = FactoryPlugin()
    assert plugin.config_schema() is FactoryConfig
    plugin.configure({"labels": "labels.json"})
    assert plugin._config.labels == "labels.json"


def test_afd_names_its_trusted_authors_and_a_repair_may_not_change_them():
    """AFD has the author rule (#4149): the adapter names the list, the list is there, and a
    repair may change neither the list nor the script that runs the rule. A repository that
    names no list has none."""
    config = load_config(workspace=REPO_ROOT, discovered_plugins={"factory": FactoryPlugin()})
    adapter = config.plugins["factory"]
    assert adapter.trusted_authors == "scripts/policy/trusted-authors.json"
    assert (REPO_ROOT / adapter.trusted_authors).is_file()
    for path in (
        adapter.trusted_authors,
        ".github/labels.json",
        "scripts/issue-labels.mjs",
        "endpoints/botcore/plugins/botcore-factory/src/botcore_factory/labels.py",
        "endpoints/botcore/plugins/botcore-factory/src/botcore_factory/gateway/service.py",
    ):
        assert matches(path, adapter.gate_paths), path
    assert FactoryConfig().trusted_authors is None


def test_matches_double_star_with_newline_in_path():
    """``**`` matches raw NUL-delimited Git paths containing literal newlines."""
    assert matches("scripts/policy/a\nb.json", ["scripts/policy/**"])
    assert matches("a\nb/uv.lock", ["**/uv.lock"])
