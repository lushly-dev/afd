"""Botcore command re-exports."""

# Dev commands re-exported from subpackage
from botcore.commands import skill as _skill
from botcore.commands.cdp import (
    cdp_attach,
    cdp_click,
    cdp_close,
    cdp_close_page,
    cdp_console,
    cdp_drag,
    cdp_emulate,
    cdp_eval,
    cdp_fill,
    cdp_fill_form,
    cdp_get_console_message,
    cdp_get_network,
    cdp_handle_dialog,
    cdp_hover,
    cdp_inspect,
    cdp_launch,
    cdp_list_network,
    cdp_list_pages,
    cdp_navigate,
    cdp_new_page,
    cdp_press,
    cdp_query,
    cdp_resize,
    cdp_screenshot,
    cdp_scroll,
    cdp_select_page,
    cdp_snapshot,
    cdp_trace_capture,
    cdp_trace_query,
    cdp_trace_summary,
    cdp_type,
    cdp_upload,
    cdp_wait,
)
from botcore.commands.changeset import (
    changeset_consume,
    changeset_create,
    changeset_delete,
    changeset_status,
)
from botcore.commands.dev import (
    dev_build,
    dev_check_coverage,
    dev_check_deps,
    dev_check_paths,
    dev_check_size,
    dev_circular_imports,
    dev_dead_code,
    dev_dep_graph,
    dev_lint,
    dev_skill_lint,
    dev_snapshot,
    dev_test,
    dev_unused_deps,
)
from botcore.commands.disk import (
    disk_keep,
    disk_reclaim,
    disk_remove_proof,
    disk_report,
    disk_restore,
    disk_run,
    disk_setup,
    disk_status,
    disk_unkeep,
)
from botcore.commands.docs import docs_check_agents, docs_check_changelog, docs_lint, docs_preflight
from botcore.commands.failing_tests import failing_tests_read
from botcore.commands.gate_outcome import (
    gate_outcome_collect,
    gate_outcome_replay,
    gate_outcome_report,
)
from botcore.commands.info import info_env, info_scripts, info_workspace
from botcore.commands.pr import pr_drift, pr_status, pr_wait
from botcore.commands.research import research_query, research_stream
from botcore.commands.skill import (
    skill_adopt,
    skill_index,
    skill_lint,
    skill_list,
    skill_seed,
    skill_status,
    skill_unadopt,
)
from botcore.commands.skill_lint import skill_lint_spec
from botcore.commands.skill_usage import (
    skill_usage_collect,
    skill_usage_effect,
    skill_usage_report,
    skill_usage_triggers,
)
from botcore.commands.spec import spec_create, spec_delete, spec_status, spec_validate
from botcore.commands.undo import undo_clear, undo_status

# Importing the module botcore.commands.skill_lint (for skill_lint_spec) binds its name on
# this package over the skill_lint command imported above, so bind the command again.
skill_lint = _skill.skill_lint  # noqa: F811

__all__ = [
    # Info
    "info_workspace",
    "info_env",
    "info_scripts",
    # Dev
    "dev_lint",
    "dev_test",
    "dev_build",
    "dev_skill_lint",
    "dev_check_size",
    "dev_check_coverage",
    "dev_check_deps",
    "dev_dead_code",
    "dev_circular_imports",
    "dev_unused_deps",
    "dev_dep_graph",
    "dev_check_paths",
    "dev_snapshot",
    # Pull request inspection
    "pr_status",
    "pr_wait",
    "pr_drift",
    # Skill registry
    "skill_seed",
    "skill_list",
    "skill_status",
    "skill_usage_collect",
    "skill_usage_report",
    "skill_usage_triggers",
    "skill_usage_effect",
    # Gate outcomes
    "gate_outcome_collect",
    "gate_outcome_replay",
    "gate_outcome_report",
    "skill_lint",
    "skill_lint_spec",
    "skill_adopt",
    "skill_unadopt",
    "skill_index",
    # Failing tests
    "failing_tests_read",
    # Changeset
    "changeset_create",
    "changeset_delete",
    "changeset_status",
    "changeset_consume",
    # Disk
    "disk_report",
    "disk_reclaim",
    "disk_setup",
    "disk_status",
    "disk_run",
    "disk_keep",
    "disk_unkeep",
    "disk_restore",
    "disk_remove_proof",
    # Docs
    "docs_lint",
    "docs_check_changelog",
    "docs_check_agents",
    "docs_preflight",
    # Research
    "research_query",
    "research_stream",
    # Spec
    "spec_create",
    "spec_delete",
    "spec_status",
    "spec_validate",
    # Undo
    "undo_status",
    "undo_clear",
    # CDP browser automation
    "cdp_launch",
    "cdp_attach",
    "cdp_close",
    "cdp_navigate",
    "cdp_wait",
    "cdp_click",
    "cdp_hover",
    "cdp_scroll",
    "cdp_drag",
    "cdp_type",
    "cdp_press",
    "cdp_inspect",
    "cdp_query",
    "cdp_snapshot",
    "cdp_fill",
    "cdp_fill_form",
    "cdp_upload",
    "cdp_handle_dialog",
    "cdp_list_pages",
    "cdp_select_page",
    "cdp_new_page",
    "cdp_close_page",
    "cdp_resize",
    "cdp_screenshot",
    "cdp_trace_capture",
    "cdp_trace_query",
    "cdp_trace_summary",
    "cdp_console",
    "cdp_get_console_message",
    "cdp_eval",
    "cdp_list_network",
    "cdp_get_network",
    "cdp_emulate",
]
