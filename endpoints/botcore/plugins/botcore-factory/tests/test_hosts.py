"""The plugin and its two hosts: admission, policies, catalog, docs and isolation."""

from __future__ import annotations

import importlib.metadata
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest
from afd import Recovery
from botcore.context import ExecutionContext
from botcore.host import build_host
from botcore.host_tokens import SCOPE_KEYS
from botcore.plugin import BotCorePlugin, PluginRegistry, discover_plugins
from conftest import REPO_ROOT
from packaging.requirements import Requirement
from packaging.version import Version

import botcore_factory
import botcore_factory.gateway
from botcore_factory import CELL_COMMANDS, FactoryPlugin
from botcore_factory.commands import POLICIES
from botcore_factory.lane_commands import LANE_POLICIES
from botcore_factory.runtime import Refusal, call

EVERY = sorted(
    [
        "cell_attach",
        "cell_park",
        "cell_register",
        "cell_scope_hold",
        "cell_scope_receipt",
        "cell_scope_resume",
        "change_get",
        "check_plan",
        "dial_get",
        "dial_set",
        "ejection_excuse",
        "event_resolve",
        "experience_accept",
        "experience_reject",
        "foreman_handoff",
        "gate_allow",
        "issue_check",
        "lane_drop",
        "lane_enqueue",
        "lane_handoff",
        "lane_handoff_status",
        "lane_handoff_sync",
        "lane_handoff_watch",
        "lane_host_list",
        "lane_host_probe",
        "lane_host_set",
        "lane_pause",
        "lane_prioritize",
        "lane_report",
        "lane_resume",
        "lane_revert",
        "lane_run",
        "lane_start",
        "lane_status",
        "lane_stop",
        "lane_wait",
        "measure_approve",
        "owner_queue",
        "plan_list",
        "pr_preview",
        "review_record",
    ]
)
#: What the factory host serves: every command, and the two every built host has.
HOST_COMMANDS = sorted([*EVERY, "info_catalog", "info_docs"])


def test_the_plugin_is_installed_under_factory_and_admitted_to_hosts():
    plugin = discover_plugins(("factory",))["factory"]
    assert isinstance(plugin, FactoryPlugin) and isinstance(plugin, BotCorePlugin)
    assert plugin.host_context_safe is True

    # Guard the declared dependency floors against silent regressions (#4952, #2607):
    # botcore 0.25.0 adds "instance" to SCOPE_KEYS (#4829) on top of 0.24.0's imports;
    # afd 0.14.0 adds afd.Recovery / CommandError.recovery.
    pyproject = tomllib.loads(
        (Path(__file__).resolve().parents[1] / "pyproject.toml").read_text(encoding="utf-8")
    )
    reqs = {Requirement(dep).name: Requirement(dep) for dep in pyproject["project"]["dependencies"]}
    for package, minimum in (("lushly-botcore", "0.25.0"), ("afd", "0.14.0")):
        floors = [
            Version(spec.version) for spec in reqs[package].specifier if spec.operator == ">="
        ]
        assert len(floors) == 1
        assert Version(minimum) <= floors[0] <= Version(importlib.metadata.version(package))
    assert "instance" in SCOPE_KEYS
    refusal = Refusal("TEST", "msg", "Run lane-status", recovery=call("lane-status")).result()
    assert refusal.error is not None
    assert refusal.error.recovery == Recovery(kind="call", command="lane-status")


def test_an_updater_s_small_steps_do_not_load_the_lane():
    """An update starts a process for each small step; loading every command in each made one
    updater test spend most of its time on imports (#5954)."""
    steps = "import botcore_factory.gateway.listen, botcore_factory.gateway.maintenance"
    lane = {"botcore_factory.commands", "botcore_factory.lane", "botcore_factory.gateway.hosts"}
    heavy = f"[m for m in sys.modules if m in {lane}]"
    done = subprocess.run(  # noqa: S603
        [sys.executable, "-c", f"import sys\n{steps}\nprint({heavy})"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert done.stdout.strip() == "[]"


@pytest.mark.parametrize("package", [botcore_factory, botcore_factory.gateway])
def test_every_public_name_loads_on_first_use(package):
    assert all(getattr(package, name) is not None for name in package.__all__)
    with pytest.raises(AttributeError, match="no attribute 'missing'"):
        _ = package.missing


def test_the_plugin_registers_commands_policies_and_a_docs_topic():
    registry = PluginRegistry()
    FactoryPlugin().register(registry)
    assert sorted(command.__name__ for command in registry.commands) == EVERY
    assert registry.policies == {**POLICIES, **LANE_POLICIES}
    assert "issue_check(numbers?, limit?, cursor?)" in registry.docs["factory"]


def test_the_factory_host_serves_every_command_and_the_cell_host_a_cell_s(make_run):
    run = make_run()
    assert run.host("factory").list_command_names() == HOST_COMMANDS
    cell = run.host("factory-cell")
    assert cell.list_command_names() == sorted(CELL_COMMANDS)
    assert "factory" in cell.docs


async def test_the_cell_host_refuses_what_cells_may_not_call(make_run):
    run = make_run()
    result = await run.call(
        "cell_register", run.host("factory-cell"), branch="b", issues=[101], route="r"
    )
    assert result.error.code == "COMMAND_NOT_FOUND"
    assert (await run.call("lane_status", run.host("factory-cell"))).success


def test_an_unknown_host_name_is_refused(make_run):
    with pytest.raises(ValueError, match="factory-cell"):
        make_run().host("factory-admin")


def test_the_catalog_carries_effects_input_schemas_and_descriptions(make_run):
    rows = {row["name"]: row for row in make_run().host().catalog()}
    assert rows["issue_check"]["effects"] == ["subprocess"]
    assert rows["dial_get"]["effects"] == ["inspect"]
    assert set(rows["cell_register"]["effects"]) == {"subprocess", "service", "history-write"}
    assert rows["dial_set"]["effects_depend_on_arguments"] is True
    schema = rows["cell_register"]["input_schema"]
    assert schema["required"] == ["issues", "branch", "route"]
    assert schema["properties"]["issues"]["type"] == "array"
    assert "cells.issuesMax" in schema["properties"]["issues"]["description"]
    assert rows["issue_check"]["description"].startswith("List untriaged issues")


async def test_an_inspection_host_denies_writes_and_subprocesses_before_they_run(make_run):
    run = make_run()
    host = run.host(profile="inspection")
    before = run.snapshot()
    denied = await run.call("cell_register", host, branch="b", issues=[101], route="r")
    assert denied.error.code == "EFFECT_DENIED"
    assert (await run.call("issue_check", host)).error.code == "EFFECT_DENIED"
    assert (await run.call("dial_get", host, key="cells.max")).success
    assert run.snapshot() == before


async def test_each_host_keeps_its_own_world(make_run):
    first, second = make_run("backlog"), make_run()
    one, two = first.host(), second.host()
    assert (await one.execute("issue_check", {})).data["dispatchable"] == [206, 201]
    assert (await two.execute("issue_check", {})).data["dispatchable"] == [101, 102, 103]


def test_a_plain_build_host_admits_the_plugin_with_its_own_policies():
    host = build_host(
        "factory",
        ExecutionContext(REPO_ROOT, profile="trusted-local"),
        plugins=("factory",),
        core_commands=(),
    )
    assert host.list_command_names() == HOST_COMMANDS


def test_the_cell_host_keeps_the_skill_sources(make_run) -> None:
    # create_host_mcp_server serves host.skills; a copy that drops it would ignore [skills].
    run = make_run()
    full, cell = run.host("factory"), run.host("factory-cell")
    assert cell.skills is not None
    assert cell.skills == full.skills


async def test_owner_dial_set_blocks_foreman_cli_and_non_human_actors_but_allows_owner_local(
    make_run,
) -> None:
    from afd.core.commands import Actor, CommandContext

    run = make_run()
    before = run.snapshot()

    # Foreman CLI carries session=... and must be refused on owner-only dials.
    foreman_refused = await run.call(
        "dial_set", key="review.enabled", value=False, session="thread-a"
    )
    assert foreman_refused.success is False
    assert foreman_refused.error.code == "CONFIRMATION_REQUIRED"
    assert run.snapshot() == before

    # HTTP / remote agent and service actors calling host.execute directly must also be refused.
    host = run.host()
    for kind in ("agent", "service"):
        actor_refused = await host.execute(
            "dial_set",
            {"key": "review.enabled", "value": False},
            CommandContext(actor=Actor(kind=kind, id="foreman")),
        )
        assert actor_refused.success is False
        assert actor_refused.error.code == "CONFIRMATION_REQUIRED"
    assert run.snapshot() == before

    # Trusted local owner CLI (no foreman session, no non-human actor) is allowed.
    owner_ok = await run.call("dial_set", key="review.enabled", value=False)
    assert owner_ok.success is True and owner_ok.data["value"] is False
    assert (await run.call("dial_get", key="review.enabled")).data["value"] is False
