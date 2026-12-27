"""Botcore command re-exports, loaded lazily on first access."""

from __future__ import annotations

import importlib
import sys
import types
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from botcore.commands.cdp import (
        cdp_attach as cdp_attach,
    )
    from botcore.commands.cdp import (
        cdp_click as cdp_click,
    )
    from botcore.commands.cdp import (
        cdp_close as cdp_close,
    )
    from botcore.commands.cdp import (
        cdp_close_page as cdp_close_page,
    )
    from botcore.commands.cdp import (
        cdp_console as cdp_console,
    )
    from botcore.commands.cdp import (
        cdp_drag as cdp_drag,
    )
    from botcore.commands.cdp import (
        cdp_emulate as cdp_emulate,
    )
    from botcore.commands.cdp import (
        cdp_eval as cdp_eval,
    )
    from botcore.commands.cdp import (
        cdp_fill as cdp_fill,
    )
    from botcore.commands.cdp import (
        cdp_fill_form as cdp_fill_form,
    )
    from botcore.commands.cdp import (
        cdp_get_console_message as cdp_get_console_message,
    )
    from botcore.commands.cdp import (
        cdp_get_network as cdp_get_network,
    )
    from botcore.commands.cdp import (
        cdp_handle_dialog as cdp_handle_dialog,
    )
    from botcore.commands.cdp import (
        cdp_hover as cdp_hover,
    )
    from botcore.commands.cdp import (
        cdp_inspect as cdp_inspect,
    )
    from botcore.commands.cdp import (
        cdp_launch as cdp_launch,
    )
    from botcore.commands.cdp import (
        cdp_list_network as cdp_list_network,
    )
    from botcore.commands.cdp import (
        cdp_list_pages as cdp_list_pages,
    )
    from botcore.commands.cdp import (
        cdp_navigate as cdp_navigate,
    )
    from botcore.commands.cdp import (
        cdp_new_page as cdp_new_page,
    )
    from botcore.commands.cdp import (
        cdp_press as cdp_press,
    )
    from botcore.commands.cdp import (
        cdp_query as cdp_query,
    )
    from botcore.commands.cdp import (
        cdp_resize as cdp_resize,
    )
    from botcore.commands.cdp import (
        cdp_screenshot as cdp_screenshot,
    )
    from botcore.commands.cdp import (
        cdp_scroll as cdp_scroll,
    )
    from botcore.commands.cdp import (
        cdp_select_page as cdp_select_page,
    )
    from botcore.commands.cdp import (
        cdp_snapshot as cdp_snapshot,
    )
    from botcore.commands.cdp import (
        cdp_trace_capture as cdp_trace_capture,
    )
    from botcore.commands.cdp import (
        cdp_trace_query as cdp_trace_query,
    )
    from botcore.commands.cdp import (
        cdp_trace_summary as cdp_trace_summary,
    )
    from botcore.commands.cdp import (
        cdp_type as cdp_type,
    )
    from botcore.commands.cdp import (
        cdp_upload as cdp_upload,
    )
    from botcore.commands.cdp import (
        cdp_wait as cdp_wait,
    )
    from botcore.commands.changeset import (
        changeset_consume as changeset_consume,
    )
    from botcore.commands.changeset import (
        changeset_create as changeset_create,
    )
    from botcore.commands.changeset import (
        changeset_delete as changeset_delete,
    )
    from botcore.commands.changeset import (
        changeset_status as changeset_status,
    )
    from botcore.commands.dev import (
        dev_build as dev_build,
    )
    from botcore.commands.dev import (
        dev_check_coverage as dev_check_coverage,
    )
    from botcore.commands.dev import (
        dev_check_deps as dev_check_deps,
    )
    from botcore.commands.dev import (
        dev_check_paths as dev_check_paths,
    )
    from botcore.commands.dev import (
        dev_check_size as dev_check_size,
    )
    from botcore.commands.dev import (
        dev_circular_imports as dev_circular_imports,
    )
    from botcore.commands.dev import (
        dev_dead_code as dev_dead_code,
    )
    from botcore.commands.dev import (
        dev_dep_graph as dev_dep_graph,
    )
    from botcore.commands.dev import (
        dev_lint as dev_lint,
    )
    from botcore.commands.dev import (
        dev_skill_lint as dev_skill_lint,
    )
    from botcore.commands.dev import (
        dev_snapshot as dev_snapshot,
    )
    from botcore.commands.dev import (
        dev_test as dev_test,
    )
    from botcore.commands.dev import (
        dev_unused_deps as dev_unused_deps,
    )
    from botcore.commands.disk import (
        disk_keep as disk_keep,
    )
    from botcore.commands.disk import (
        disk_reclaim as disk_reclaim,
    )
    from botcore.commands.disk import (
        disk_remove_proof as disk_remove_proof,
    )
    from botcore.commands.disk import (
        disk_report as disk_report,
    )
    from botcore.commands.disk import (
        disk_restore as disk_restore,
    )
    from botcore.commands.disk import (
        disk_run as disk_run,
    )
    from botcore.commands.disk import (
        disk_setup as disk_setup,
    )
    from botcore.commands.disk import (
        disk_status as disk_status,
    )
    from botcore.commands.disk import (
        disk_unkeep as disk_unkeep,
    )
    from botcore.commands.docs import (
        docs_check_agents as docs_check_agents,
    )
    from botcore.commands.docs import (
        docs_check_changelog as docs_check_changelog,
    )
    from botcore.commands.docs import (
        docs_lint as docs_lint,
    )
    from botcore.commands.docs import (
        docs_preflight as docs_preflight,
    )
    from botcore.commands.failing_tests import failing_tests_read as failing_tests_read
    from botcore.commands.gate_outcome import (
        gate_outcome_collect as gate_outcome_collect,
    )
    from botcore.commands.gate_outcome import (
        gate_outcome_replay as gate_outcome_replay,
    )
    from botcore.commands.gate_outcome import (
        gate_outcome_report as gate_outcome_report,
    )
    from botcore.commands.info import (
        info_env as info_env,
    )
    from botcore.commands.info import (
        info_scripts as info_scripts,
    )
    from botcore.commands.info import (
        info_workspace as info_workspace,
    )
    from botcore.commands.pr import (
        pr_drift as pr_drift,
    )
    from botcore.commands.pr import (
        pr_status as pr_status,
    )
    from botcore.commands.pr import (
        pr_wait as pr_wait,
    )
    from botcore.commands.research import (
        research_query as research_query,
    )
    from botcore.commands.research import (
        research_stream as research_stream,
    )
    from botcore.commands.skill import (
        skill_adopt as skill_adopt,
    )
    from botcore.commands.skill import (
        skill_index as skill_index,
    )
    from botcore.commands.skill import (
        skill_lint as skill_lint,
    )
    from botcore.commands.skill import (
        skill_list as skill_list,
    )
    from botcore.commands.skill import (
        skill_seed as skill_seed,
    )
    from botcore.commands.skill import (
        skill_status as skill_status,
    )
    from botcore.commands.skill import (
        skill_unadopt as skill_unadopt,
    )
    from botcore.commands.skill_lint import skill_lint_spec as skill_lint_spec
    from botcore.commands.skill_usage import (
        skill_usage_collect as skill_usage_collect,
    )
    from botcore.commands.skill_usage import (
        skill_usage_effect as skill_usage_effect,
    )
    from botcore.commands.skill_usage import (
        skill_usage_report as skill_usage_report,
    )
    from botcore.commands.skill_usage import (
        skill_usage_triggers as skill_usage_triggers,
    )
    from botcore.commands.spec import (
        spec_create as spec_create,
    )
    from botcore.commands.spec import (
        spec_delete as spec_delete,
    )
    from botcore.commands.spec import (
        spec_status as spec_status,
    )
    from botcore.commands.spec import (
        spec_validate as spec_validate,
    )
    from botcore.commands.undo import (
        undo_clear as undo_clear,
    )
    from botcore.commands.undo import (
        undo_status as undo_status,
    )

#: Every core command mapped to the module that defines it, so importing ``botcore.commands``
#: or loading one command loads only that command's package rather than all core commands.
_COMMAND_MODULES: dict[str, str] = {
    # Info
    "info_workspace": "botcore.commands.info",
    "info_env": "botcore.commands.info",
    "info_scripts": "botcore.commands.info",
    # Dev
    "dev_lint": "botcore.commands.dev.core",
    "dev_test": "botcore.commands.dev.core",
    "dev_build": "botcore.commands.dev.core",
    "dev_skill_lint": "botcore.commands.dev.core",
    "dev_check_size": "botcore.commands.dev.quality",
    "dev_check_coverage": "botcore.commands.dev.quality",
    "dev_check_deps": "botcore.commands.dev.quality",
    "dev_dead_code": "botcore.commands.dev.analysis",
    "dev_circular_imports": "botcore.commands.dev.analysis",
    "dev_unused_deps": "botcore.commands.dev.analysis",
    "dev_dep_graph": "botcore.commands.dev.analysis",
    "dev_check_paths": "botcore.commands.dev.portability",
    "dev_snapshot": "botcore.commands.dev.snapshot",
    # Pull request inspection
    "pr_status": "botcore.commands.pr.status",
    "pr_wait": "botcore.commands.pr.wait",
    "pr_drift": "botcore.commands.pr.drift",
    # Skill registry
    "skill_seed": "botcore.commands.skill.seed",
    "skill_list": "botcore.commands.skill.list",
    "skill_status": "botcore.commands.skill.status",
    "skill_usage_collect": "botcore.commands.skill_usage.collect",
    "skill_usage_report": "botcore.commands.skill_usage.report",
    "skill_usage_triggers": "botcore.commands.skill_usage.triggers",
    "skill_usage_effect": "botcore.commands.skill_usage.effect",
    # Gate outcomes
    "gate_outcome_collect": "botcore.commands.gate_outcome.collect",
    "gate_outcome_replay": "botcore.commands.gate_outcome.replay",
    "gate_outcome_report": "botcore.commands.gate_outcome.report",
    "skill_lint": "botcore.commands.skill.lint",
    "skill_lint_spec": "botcore.commands.skill_lint",
    "skill_adopt": "botcore.commands.skill.adopt",
    "skill_unadopt": "botcore.commands.skill.adopt",
    "skill_index": "botcore.commands.skill.index",
    # Failing tests
    "failing_tests_read": "botcore.commands.failing_tests",
    # Changeset
    "changeset_create": "botcore.commands.changeset",
    "changeset_delete": "botcore.commands.changeset",
    "changeset_status": "botcore.commands.changeset",
    "changeset_consume": "botcore.commands.changeset",
    # Disk
    "disk_report": "botcore.commands.disk.report",
    "disk_reclaim": "botcore.commands.disk.reclaim",
    "disk_setup": "botcore.commands.disk.setup",
    "disk_status": "botcore.commands.disk.setup",
    "disk_run": "botcore.commands.disk.setup",
    "disk_keep": "botcore.commands.disk.keep",
    "disk_unkeep": "botcore.commands.disk.keep",
    "disk_restore": "botcore.commands.disk.keep",
    "disk_remove_proof": "botcore.commands.disk.proof",
    # Docs
    "docs_lint": "botcore.commands.docs",
    "docs_check_changelog": "botcore.commands.docs",
    "docs_check_agents": "botcore.commands.docs",
    "docs_preflight": "botcore.commands.docs",
    # Research
    "research_query": "botcore.commands.research",
    "research_stream": "botcore.commands.research",
    # Spec
    "spec_create": "botcore.commands.spec",
    "spec_delete": "botcore.commands.spec",
    "spec_status": "botcore.commands.spec",
    "spec_validate": "botcore.commands.spec",
    # Undo
    "undo_status": "botcore.commands.undo",
    "undo_clear": "botcore.commands.undo",
    # CDP browser automation
    "cdp_launch": "botcore.commands.cdp.launcher",
    "cdp_attach": "botcore.commands.cdp.launcher",
    "cdp_close": "botcore.commands.cdp.launcher",
    "cdp_navigate": "botcore.commands.cdp.navigation",
    "cdp_wait": "botcore.commands.cdp.navigation",
    "cdp_click": "botcore.commands.cdp.interaction",
    "cdp_hover": "botcore.commands.cdp.interaction",
    "cdp_scroll": "botcore.commands.cdp.interaction",
    "cdp_drag": "botcore.commands.cdp.interaction",
    "cdp_type": "botcore.commands.cdp.interaction",
    "cdp_press": "botcore.commands.cdp.interaction",
    "cdp_inspect": "botcore.commands.cdp.inspection",
    "cdp_query": "botcore.commands.cdp.inspection",
    "cdp_snapshot": "botcore.commands.cdp.inspection",
    "cdp_fill": "botcore.commands.cdp.forms",
    "cdp_fill_form": "botcore.commands.cdp.forms",
    "cdp_upload": "botcore.commands.cdp.forms",
    "cdp_handle_dialog": "botcore.commands.cdp.forms",
    "cdp_list_pages": "botcore.commands.cdp.forms",
    "cdp_select_page": "botcore.commands.cdp.forms",
    "cdp_new_page": "botcore.commands.cdp.forms",
    "cdp_close_page": "botcore.commands.cdp.forms",
    "cdp_resize": "botcore.commands.cdp.forms",
    "cdp_screenshot": "botcore.commands.cdp.diagnostics",
    "cdp_trace_capture": "botcore.commands.cdp.tracing",
    "cdp_trace_query": "botcore.commands.cdp.trace_analysis",
    "cdp_trace_summary": "botcore.commands.cdp.trace_analysis",
    "cdp_console": "botcore.commands.cdp.diagnostics",
    "cdp_get_console_message": "botcore.commands.cdp.diagnostics",
    "cdp_eval": "botcore.commands.cdp.diagnostics",
    "cdp_list_network": "botcore.commands.cdp.diagnostics",
    "cdp_get_network": "botcore.commands.cdp.diagnostics",
    "cdp_emulate": "botcore.commands.cdp.diagnostics",
}


class _CommandsModule(types.ModuleType):
    """Keep importing ``botcore.commands.skill_lint`` from shadowing the ``skill_lint`` command."""

    def __setattr__(self, name: str, value: Any) -> None:
        if name in _COMMAND_MODULES and isinstance(value, types.ModuleType):
            return
        super().__setattr__(name, value)


sys.modules[__name__].__class__ = _CommandsModule


def load_command(name: str) -> Callable[..., Any]:
    """Import and return the defining handler for core command ``name``."""
    module_name = _COMMAND_MODULES.get(name)
    if module_name is None:
        raise KeyError(f"Unknown core command: {name}")
    handler: Callable[..., Any] = getattr(importlib.import_module(module_name), name)
    return handler


#: Submodules previously bound on ``botcore.commands`` by eager imports (excluding
#: ``skill_lint``, where ``botcore.commands.skill_lint`` exports the command callable).
_LAZY_SUBMODULES: frozenset[str] = frozenset(
    {
        "cdp",
        "changeset",
        "dev",
        "disk",
        "docs",
        "failing_tests",
        "gate_outcome",
        "info",
        "pr",
        "research",
        "skill",
        "skill_usage",
        "spec",
        "undo",
    }
)


def __getattr__(name: str) -> Any:
    if name in _COMMAND_MODULES:
        handler = load_command(name)
        globals()[name] = handler
        return handler
    if name in _LAZY_SUBMODULES:
        return importlib.import_module(f"{__name__}.{name}")
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(_COMMAND_MODULES) | set(_LAZY_SUBMODULES))


__all__ = list(_COMMAND_MODULES)
