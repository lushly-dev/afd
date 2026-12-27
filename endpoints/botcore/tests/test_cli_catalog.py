"""Every core command on the managed surface, and the botcore CLI generated from it (#1792)."""

from __future__ import annotations

import importlib
import inspect
import json
import os
from pathlib import Path

import click
import pytest
from click.testing import CliRunner

from botcore import commands
from botcore.cli import SHAPES, cli, cli_commands
from botcore.context import ExecutionContext
from botcore.host import CDP_POLICIES, CORE_POLICIES, HOST_COMMANDS, TOOL_POLICIES, build_host
from botcore.host_cli import CliShape

ALL_POLICIES = {**CORE_POLICIES, **TOOL_POLICIES, **CDP_POLICIES}

#: The subcommands the hand-written CLI had, each with its positional argument count and
#: flags (less --json and --help). People and scripts call these; each must keep working.
LEGACY = {
    "cdp attach": (0, ("--endpoint", "--force", "--port", "--profile-dir")),
    "cdp click": (
        1,
        ("--alt", "--button", "--ctrl", "--deep", "--double", "--shift", "--x", "--y"),
    ),
    "cdp close": (0, ()),
    "cdp close-page": (1, ()),
    "cdp console": (0, ("--clear", "--grep", "--level", "--tail")),
    "cdp drag": (1, ("--dx", "--dy", "--to")),
    "cdp emulate": (
        0,
        ("--color-scheme", "--cpu-throttle", "--offline", "--reset", "--user-agent", "--viewport"),
    ),
    "cdp eval": (1, ()),
    "cdp fill": (2, ("--deep",)),
    "cdp fill-form": (1, ()),
    "cdp get-console-message": (1, ()),
    "cdp get-network": (1, ()),
    "cdp handle-dialog": (0, ("--action", "--prompt-text")),
    "cdp hover": (1, ("--deep",)),
    "cdp inspect": (
        1,
        ("--attr", "--enabled", "--focused", "--prop", "--style", "--text", "--visible"),
    ),
    "cdp launch": (0, ("--force", "--headless", "--port", "--profile-dir", "--url")),
    "cdp list-network": (0, ("--limit", "--resource-type")),
    "cdp list-pages": (0, ()),
    "cdp navigate": (1, ("--wait-until",)),
    "cdp new-page": (0, ("--url",)),
    "cdp press": (1, ("--deep", "--selector")),
    "cdp query": (1, ("--deep", "--no-deep")),
    "cdp resize": (2, ()),
    "cdp screenshot": (0, ("--full-page", "--path")),
    "cdp scroll": (0, ("--deep", "--selector", "--x", "--y")),
    "cdp select-page": (1, ()),
    "cdp snapshot": (0, ("--root-selector",)),
    "cdp trace-capture": (
        0,
        (
            "--categories",
            "--name",
            "--path",
            "--settle-ms",
            "--stream-compression",
            "--stream-format",
            "--timeout-ms",
            "--url",
            "--wait-until",
        ),
    ),
    "cdp trace-query": (2, ("--limit",)),
    "cdp trace-summary": (1, ("--long-task-threshold-ms", "--top-limit")),
    "cdp type": (1, ("--deep", "--delay-ms", "--selector")),
    "cdp upload": (2, ("--deep",)),
    "cdp wait": (0, ("--hidden", "--ms", "--selector", "--text", "--timeout-ms")),
    "changeset-consume": (0, ("--version", "-v")),
    "changeset-create": (0, ("--description", "--type", "-d")),
    "changeset-status": (0, ()),
    "dev-snapshot": (0, ("--base", "--compare-to", "--path")),
    "disk-keep": (1, ("--reason", "--until")),
    "disk-reclaim": (0, ("--apply", "--include-restorable", "--pressure", "--repo", "--tier")),
    "disk-report": (0, ("--budget", "--repo", "--unclassified")),
    "disk-remove-proof": (1, ("--repo",)),
    "disk-restore": (1, ()),
    "disk-run": (0, ("--force",)),
    "disk-setup": (
        0,
        ("--keep-landed", "--no-schedule", "--remove-landed", "--repo", "--uninstall"),
    ),
    "disk-status": (0, ()),
    "disk-unkeep": (1, ()),
    "failing-tests-read": (0, ("--exit-code", "--file")),
    "gate-outcome-collect": (0, ("--rebuild", "--requests", "--since-days", "--source")),
    "gate-outcome-report": (
        0,
        (
            "--area",
            "--by",
            "--check",
            "--days",
            "--decision",
            "--due",
            "--ending-days-ago",
            "--finding-class",
            "--limit",
            "--not-due",
            "--pull-request",
            "--sort",
            "--where",
            "--workflow",
        ),
    ),
    "info": (0, ()),
    "pr-drift": (1, ("--after-rebase-from", "--fetch", "--repo", "--scan-overlapping-prs")),
    "pr-status": (1, ("--repo",)),
    "pr-wait": (
        1,
        ("--interval", "--max-polls", "--persist-state", "--repo", "--timeout", "--until"),
    ),
    "skill-lint": (1, ()),
    "skill-list": (0, ("--show-source",)),
    "skill-seed": (0, ("--dry-run", "--update")),
    "skill-status": (0, ()),
    "skill-usage-collect": (0, ("--machine", "--rebuild", "--since-days", "--t3-store")),
    "skill-usage-effect": (0, ("--days", "--repo")),
    "skill-usage-report": (
        0,
        ("--agent", "--days", "--ending-days-ago", "--harness", "--limit", "--project", "--skill"),
    ),
    "skill-usage-triggers": (0, ("--days", "--repo")),
}

_SKILL = "---\nname: demo\ndescription: Demo skill for the test.\n---\n\nBody.\n"


def test_every_core_command_has_a_policy() -> None:
    assert [name for name in commands.__all__ if name not in ALL_POLICIES] == []
    assert set(ALL_POLICIES) == set(commands.__all__)
    assert not set(CORE_POLICIES) & set(TOOL_POLICIES)
    assert not set(TOOL_POLICIES) & set(CDP_POLICIES)


def test_every_export_is_the_command_not_a_module() -> None:
    """The submodule botcore.commands.skill_lint once hid the skill_lint command."""
    for name in commands.__all__:
        handler = getattr(commands, name)
        assert callable(handler), name
        assert handler.__name__ == name


@pytest.mark.parametrize("profile", ["inspection", "remote-caller", "trusted-local"])
def test_build_host_admits_every_core_command(tmp_path: Path, profile: str) -> None:
    context = ExecutionContext(tmp_path, profile=profile)
    host = build_host("everything", context, core_commands=tuple(commands.__all__))
    assert set(commands.__all__) <= set(host.list_command_names())
    rows = {row["name"]: row for row in host.catalog()}
    assert rows["disk_reclaim"]["effects_depend_on_arguments"] is True
    assert rows["docs_lint"]["paths"] == ["path"]


def test_default_core_commands_are_unchanged(tmp_path: Path) -> None:
    """Hosts that take the default set (Alfred derives its own from CORE_POLICIES) keep
    their catalogs: the tool commands are opt-in."""
    host = build_host("default", ExecutionContext(tmp_path))
    hosted = {handler.__name__ for handler in HOST_COMMANDS}
    assert set(host.list_command_names()) == {*CORE_POLICIES, *hosted}


@pytest.mark.parametrize(
    ("name", "arguments", "effects"),
    [
        ("disk_reclaim", {}, {"subprocess", "service", "history-write"}),
        (
            "disk_reclaim",
            {"apply": True},
            {"subprocess", "service", "history-write", "artifact-write"},
        ),
        ("disk_setup", {"uninstall": True}, {"subprocess", "config-write"}),
        ("disk_setup", {"install_schedule": False}, {"subprocess", "config-write"}),
        (
            "disk_setup",
            {},
            {"subprocess", "config-write", "history-write", "artifact-write", "service"},
        ),
        ("skill_seed", {"dry_run": True}, {"inspect"}),
        ("skill_seed", {}, {"source-write"}),
        ("skill_index", {"write": False}, {"inspect"}),
        ("skill_index", {}, {"source-write"}),
        ("pr_wait", {"persist_state": True}, {"subprocess", "service", "history-write"}),
        ("pr_wait", {}, {"subprocess", "service"}),
        ("dev_check_size", {"staged_only": True}, {"subprocess"}),
        ("dev_check_size", {}, {"inspect"}),
        ("dev_dep_graph", {"language": "python"}, {"inspect"}),
        ("dev_dep_graph", {}, {"subprocess"}),
    ],
)
def test_argument_dependent_effects(name: str, arguments: dict, effects: set[str]) -> None:
    policy = TOOL_POLICIES[name]
    assert callable(policy.effects)
    bound = inspect.signature(getattr(commands, name)).bind(**arguments)
    bound.apply_defaults()  # As CommandHost.validate_call does before reading effects.
    assert set(policy.effects(dict(bound.arguments))) == effects
    assert effects <= set(policy.declared())


async def test_inspection_host_refuses_a_writing_tool_before_it_runs(tmp_path: Path) -> None:
    host = build_host(
        "inspect", ExecutionContext(tmp_path), core_commands=("disk_reclaim", "skill_seed")
    )
    for name in ("disk_reclaim", "skill_seed"):
        result = await host.execute(name, {})
        assert result.error is not None and result.error.code == "EFFECT_DENIED", name
    dry = await host.execute("skill_seed", {"dry_run": True})
    assert dry.error is None or dry.error.code != "EFFECT_DENIED"


@pytest.mark.parametrize("command", ["skill_adopt", "skill_unadopt"])
@pytest.mark.parametrize("name", ["../outside", "a/b", "a\\b", "..", "", "a\x00b"])
async def test_skill_ownership_refuses_a_name_outside_the_skills_directory(
    tmp_path: Path, command: str, name: str
) -> None:
    (tmp_path / ".git").mkdir()
    context = ExecutionContext(tmp_path, profile="trusted-local")
    host = build_host("skills", context, core_commands=(command,))
    result = await host.execute(command, {"name": name})
    assert result.error is not None and result.error.code == "INVALID_SKILL_NAME"


async def test_skill_lint_spec_defaults_to_the_host_target(tmp_path: Path) -> None:
    """Not the process's working directory, which may lie outside the target."""
    skill = tmp_path / "skills" / "demo"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(_SKILL, encoding="utf-8")
    context = ExecutionContext(tmp_path, profile="trusted-local")
    host = build_host("lint", context, core_commands=("skill_lint_spec",))
    result = await host.execute("skill_lint_spec", {})
    assert result.success, result.error
    assert result.data["total"] == 1


def _subcommand(path: str) -> click.Command:
    command: click.Command = cli
    context = click.Context(cli, info_name="botcore")
    for part in path.split():
        assert isinstance(command, click.Group)
        found = command.get_command(context, part)
        assert found is not None, f"botcore {path} is gone"
        command, context = found, click.Context(found, parent=context, info_name=part)
    return command


@pytest.mark.parametrize("path", sorted(LEGACY))
def test_legacy_invocations_keep_their_flags(path: str) -> None:
    command = _subcommand(path)
    arguments, flags = LEGACY[path]
    spelled = {
        spelling
        for param in command.params
        if isinstance(param, click.Option)
        for spelling in (*param.opts, *param.secondary_opts)
    }
    assert set(flags) <= spelled, f"botcore {path} lost {sorted(set(flags) - spelled)}"
    assert "--json" in spelled
    assert len([param for param in command.params if isinstance(param, click.Argument)]) == (
        arguments
    )


def test_every_cli_command_is_a_subcommand() -> None:
    context = click.Context(cli, info_name="botcore")
    top = set(cli.list_commands(context))
    cdp = cli.get_command(context, "cdp")
    assert isinstance(cdp, click.Group)
    browser = set(cdp.list_commands(context))
    for name in cli_commands():
        if name == "research_stream":  # Streams; no host surface serves it yet.
            continue
        spelled = SHAPES.get(name, CliShape()).cli_name(name, "cdp_")
        assert spelled in (browser if name.startswith("cdp_") else top), name


def test_help_lists_generated_and_written_commands() -> None:
    result = CliRunner().invoke(cli, ["--help"])
    assert result.exit_code == 0, result.output
    for name in ("init", "serve", "docs", "host-token", "cdp", "disk-reclaim", "docs-lint"):
        assert name in result.output


def test_a_cli_call_runs_through_the_host_policy(tmp_path: Path, monkeypatch) -> None:
    """A path argument outside the workspace is refused, as on any host surface."""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / ".git").mkdir()
    (tmp_path / "outside").mkdir()
    monkeypatch.chdir(workspace)
    result = CliRunner().invoke(cli, ["--json", "skill-lint", "../outside"])
    assert result.exit_code == 1
    assert json.loads(result.output)["error"]["code"] == "INVALID_TARGET_OR_INPUT"


def test_a_relative_path_is_read_from_the_working_directory(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "ws"
    skill = workspace / "nested" / "skills" / "demo"
    skill.mkdir(parents=True)
    (workspace / ".git").mkdir()
    (skill / "SKILL.md").write_text(_SKILL, encoding="utf-8")
    monkeypatch.chdir(workspace / "nested")
    result = CliRunner().invoke(cli, ["--json", "skill-lint", "skills"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["data"]["total"] == 1
    bare = CliRunner().invoke(cli, ["skill-lint", "--json"])  # No path: the working directory.
    assert bare.exit_code == 0, bare.output
    assert json.loads(bare.output)["data"]["total"] == 1


def test_a_failed_quality_verdict_exits_one(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / ".git").mkdir()
    (tmp_path / "spec.md").write_text("not a spec\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(cli, ["--json", "spec-validate", "spec.md"])
    payload = json.loads(result.output)
    status = (payload.get("metadata") or {}).get("quality", {}).get("status")
    assert status in {"failed", "error"}
    assert result.exit_code == 1


def test_the_cli_keeps_the_working_directory(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / ".git").mkdir()
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(cli, ["--json", "undo-status"])
    assert result.exit_code == 0, result.output
    assert Path(os.getcwd()) == tmp_path


_FAMILY = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    ("source", "module", "plugin"),
    [
        ("packages/botcore-agents/src", "botcore_agents", "AgentsPlugin"),
        ("packages/botcore-llm/src", "botcore_llm", "LlmPlugin"),
        ("packages/botcore-memory/src", "botcore_memory", "MemoryPlugin"),
        ("plugins/botcore-teams/src", "botcore_teams", "TeamsPlugin"),
        ("plugins/botcore-factory/src", "botcore_factory", "FactoryPlugin"),
        ("botcore-connectors/src", "botcore_connectors", "ConnectorsPlugin"),
    ],
)
def test_each_family_plugin_states_whether_it_is_host_context_safe(
    source: str, module: str, plugin: str, monkeypatch
) -> None:
    """Each plugin declares host_context_safe itself, after an audit; one that is not safe
    says why in its docstring."""
    for folder in ("packages/botcore-llm/src", source):  # botcore_agents imports botcore_llm
        monkeypatch.syspath_prepend(str(_FAMILY / folder))
    try:
        # Both steps load code: botcore_factory imports its plugin when the name is first read.
        cls = getattr(importlib.import_module(module), plugin)
    except ImportError as exc:  # A dependency of the plugin this environment lacks.
        pytest.skip(f"{module} does not import here: {exc}")
    assert "host_context_safe" in vars(cls)
    assert isinstance(cls.host_context_safe, bool)
    if not cls.host_context_safe:
        assert "Not host-context-safe" in (cls.__doc__ or "")


def test_a_workspace_config_that_fails_to_load_is_reported(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / ".git").mkdir()
    (tmp_path / "botcore.toml").write_text("not_a_setting = 1\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(cli, ["--json", "undo-status"])
    assert result.exit_code == 1
    failure = json.loads(result.output)["error"]
    assert failure["code"] == "HOST_UNAVAILABLE"
    assert failure["suggestion"]


def test_docs_lint_checks_links_across_the_repository_from_a_unit(
    tmp_path: Path, monkeypatch
) -> None:
    """The CLI host's worktree is the repository, so a link from one unit to the
    repository's root is checked rather than reported as outside the workspace."""
    (tmp_path / ".git").mkdir()
    (tmp_path / "other.md").write_text("# Other\n", encoding="utf-8")
    unit = tmp_path / "unit"
    unit.mkdir()
    (unit / "pyproject.toml").write_text("[project]\nname = 'unit'\n", encoding="utf-8")
    (unit / "doc.md").write_text("# Doc\n\nSee [other](../other.md).\n", encoding="utf-8")
    monkeypatch.chdir(unit)
    result = CliRunner().invoke(cli, ["--json", "docs-lint", "--path", "doc.md"])
    assert result.exit_code == 0, result.output
    assert "link-outside-workspace" not in result.output


def test_aliases_work_but_are_listed_once() -> None:
    result = CliRunner().invoke(cli, ["--help"])
    assert result.exit_code == 0
    assert "info-workspace" in result.output and "skill-lint-spec" not in result.output
    assert CliRunner().invoke(cli, ["skill-lint-spec", "--help"]).exit_code == 0


async def test_plugin_dirs_outside_the_target_are_refused(tmp_path: Path) -> None:
    """A caller cannot make a host read, or seed from, skill folders outside its target."""
    target = tmp_path / "ws"
    target.mkdir()
    (tmp_path / "elsewhere").mkdir()
    names = ("skill_list", "skill_status", "skill_seed")
    host = build_host("skills", ExecutionContext(target), core_commands=names)
    for name, arguments in (
        ("skill_list", {}),
        ("skill_status", {}),
        ("skill_seed", {"dry_run": True}),
    ):
        result = await host.execute(name, {**arguments, "plugin_dirs": ["../elsewhere"]})
        assert result.error is not None and result.error.code == "INVALID_TARGET_OR_INPUT", name


def test_docs_preflight_runs_its_checks_through_the_cli_host(tmp_path: Path, monkeypatch) -> None:
    """Its pipeline calls the serving host, not the global registry, which a host leaves
    empty."""
    import subprocess

    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)  # noqa: S603, S607
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(cli, ["--json", "docs-preflight"])
    payload = json.loads(result.output)
    assert payload["success"] is True, payload
    assert result.exit_code == 0


@pytest.mark.parametrize("fields", ["[1, 2]", "123", '[["a", 1]]', '"text"'])
def test_fill_form_takes_a_json_object_only(fields: str) -> None:
    result = CliRunner().invoke(cli, ["cdp", "fill-form", fields])
    assert result.exit_code == 2, result.output  # A usage error, before a browser is reached.
    assert "JSON object" in result.output


def test_cli_host_commands_match_host_commands() -> None:
    """The CLI's static host-command list stays in sync with ``botcore.host.HOST_COMMANDS``."""
    from botcore.cli import _HOST_COMMANDS

    assert _HOST_COMMANDS == tuple(handler.__name__ for handler in HOST_COMMANDS)


def test_cli_info_catalog_and_info_docs_serve_full_catalog_and_topics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``info-catalog`` still admits every core command and ``info-docs`` still loads topics."""
    (tmp_path / ".git").mkdir()
    monkeypatch.chdir(tmp_path)
    catalog_res = CliRunner().invoke(cli, ["info-catalog", "--json"])
    assert catalog_res.exit_code == 0, catalog_res.output
    catalog_data = json.loads(catalog_res.output)["data"]
    names = {row["name"] for row in catalog_data["commands"]}
    assert set(cli_commands()) <= names
    assert {"info_catalog", "info_docs"} <= names
    assert catalog_data["topics"]

    docs_res = CliRunner().invoke(cli, ["info-docs", "--json"])
    assert docs_res.exit_code == 0, docs_res.output
    docs_data = json.loads(docs_res.output)["data"]
    assert docs_data["topic"] == "overview"
    assert "# botcore — Topics" in docs_data["text"]


def test_import_cli_does_not_load_commands_or_host() -> None:
    """Importing ``botcore.cli`` and running ``--version`` loads neither commands nor host."""
    import subprocess
    import sys

    script = """
import json, sys
import botcore
import botcore.cli
try:
    botcore.cli.cli.main(["--version"], prog_name="botcore", standalone_mode=False)
except SystemExit:
    pass
forbidden = [
    "afd",
    "botcore.host",
    "botcore.server",
    "botcore.docs",
    "botcore.commands",
    "botcore.commands.failing_tests",
    "botcore.commands.gate_outcome",
    "botcore.commands.cdp",
    "botcore.commands.disk",
]
loaded = [name for name in forbidden if name in sys.modules]
print(json.dumps({"version": botcore.__version__, "loaded": loaded}), file=sys.stderr)
"""
    done = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=True
    )
    assert "botcore, version" in done.stdout
    payload = json.loads(done.stderr.strip().splitlines()[-1])
    assert payload["version"] in done.stdout
    assert payload["loaded"] == []


def test_running_one_cli_command_loads_only_that_command_and_builds_host_once(
    tmp_path: Path,
) -> None:
    """Running one CLI subcommand loads only its module, builds one host and one schema."""
    import subprocess
    import sys

    (tmp_path / ".git").mkdir()
    script = """
import json, sys
import click
import botcore.cli
import botcore.host_inputs as host_inputs

described = []
real_describe = host_inputs.describe_inputs
def counting_describe(handler):
    described.append(getattr(handler, "__name__", str(handler)))
    return real_describe(handler)
host_inputs.describe_inputs = counting_describe

ctx = click.Context(botcore.cli.cli, info_name="botcore")
cmd = botcore.cli.cli.get_command(ctx, "failing-tests-read")
assert cmd is not None
host_loaded_during_lookup = "botcore.host" in sys.modules

hosts_built = 0
orig_cli_host = botcore.cli._cli_host
def wrapped_cli_host(command=None):
    import botcore.host as host_mod
    real_init = host_mod.CommandHost.__init__
    def counting_init(self, *args, **kwargs):
        global hosts_built
        hosts_built += 1
        return real_init(self, *args, **kwargs)
    host_mod.CommandHost.__init__ = counting_init
    try:
        return orig_cli_host(command)
    finally:
        host_mod.CommandHost.__init__ = real_init
botcore.cli._cli_host = wrapped_cli_host

try:
    botcore.cli.cli.main(
        ["failing-tests-read", "--exit-code", "1", "--json"],
        prog_name="botcore",
        standalone_mode=False,
    )
except SystemExit:
    pass

unrelated = [
    "afd.server",
    "botcore.server",
    "botcore.docs",
    "botcore.commands.gate_outcome",
    "botcore.commands.cdp",
    "botcore.commands.disk",
    "botcore.commands.dev",
    "botcore.commands.pr",
    "botcore.commands.docs",
    "botcore.commands.skill",
    "botcore.commands.skill_usage",
    "botcore.commands.research",
    "botcore.commands.changeset",
    "botcore.commands.spec",
    "botcore.commands.undo",
    "botcore.commands.info",
]
print(
    json.dumps({
        "host_loaded_during_lookup": host_loaded_during_lookup,
        "hosts_built": hosts_built,
        "described": described,
        "loaded_target": "botcore.commands.failing_tests" in sys.modules,
        "loaded_unrelated": [name for name in unrelated if name in sys.modules],
    }),
    file=sys.stderr,
)
"""
    done = subprocess.run(
        [sys.executable, "-c", script],
        input="",
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    out = json.loads(done.stdout)
    assert out["success"] is True
    assert out["data"]["exit_code"] == 1
    meta = json.loads(done.stderr.strip().splitlines()[-1])
    assert meta["host_loaded_during_lookup"] is False
    assert meta["loaded_target"] is True
    assert meta["loaded_unrelated"] == []
    assert meta["hosts_built"] == 1
    assert meta["described"] == ["failing_tests_read"]


def test_lazy_exports_preserve_public_imports_and_skill_lint_precedence() -> None:
    """Lazy ``botcore`` and ``botcore.commands`` exports keep public imports and guard
    ``botcore.commands.skill_lint`` against being shadowed by the submodule of that name."""
    import subprocess
    import sys

    script = """
import importlib
import botcore
import botcore.commands as cmds

# Accessing skill_lint_spec first imports submodule botcore.commands.skill_lint;
# botcore.commands.skill_lint must still resolve to the command callable, not the module.
from botcore.commands.skill_lint import skill_lint_spec
assert callable(skill_lint_spec)
assert callable(cmds.skill_lint) and cmds.skill_lint.__name__ == "skill_lint"
assert cmds.skill_lint_spec is skill_lint_spec

assert set(botcore.__all__) <= set(dir(botcore))
for name in botcore.__all__:
    assert hasattr(botcore, name), name

assert set(cmds.__all__) <= set(dir(cmds))
try:
    getattr(botcore, "no_such_export_xyz")
except AttributeError:
    pass
else:
    raise AssertionError("expected AttributeError on botcore")

try:
    getattr(cmds, "no_such_command_xyz")
except AttributeError:
    pass
else:
    raise AssertionError("expected AttributeError on botcore.commands")
"""
    subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=True)

    # Reverse order: reading cmds.skill_lint first, then importing botcore.commands.skill_lint.
    script_reverse = """
import importlib
import botcore.commands as cmds

first = cmds.skill_lint
assert callable(first) and first.__name__ == "skill_lint"
importlib.import_module("botcore.commands.skill_lint")
assert cmds.skill_lint is first
"""
    subprocess.run(
        [sys.executable, "-c", script_reverse], capture_output=True, text=True, check=True
    )


def test_lazy_botcore_registry_export_is_not_shadowed_by_submodule() -> None:
    """Importing ``botcore.registry`` (directly or via ``get_client``) must not shadow
    the ``botcore.registry`` SimpleRegistry export with the submodule."""
    import subprocess
    import sys

    for script in (
        """
import types
from botcore import get_client, registry
assert callable(get_client)
assert not isinstance(registry, types.ModuleType)
assert hasattr(registry, "register") and hasattr(registry, "has_command")
""",
        """
import types
import botcore.registry  # noqa: F401
from botcore import registry
assert not isinstance(registry, types.ModuleType)
assert hasattr(registry, "register") and hasattr(registry, "has_command")
""",
        """
import types
from botcore import create_mcp_server, get_client, registry
assert callable(create_mcp_server) and callable(get_client)
assert not isinstance(registry, types.ModuleType)
assert hasattr(registry, "register")
""",
    ):
        subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=True)
