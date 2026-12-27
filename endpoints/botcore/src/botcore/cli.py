"""CLI entry point for botcore.

Every core command's subcommand is generated from the catalog of the host the CLI builds
(``botcore.host_cli``), so the CLI, MCP and DirectClient serve one set of commands under
one policy. ``init``, ``serve``, ``host-token`` and ``docs`` are written by hand: none is a
command (``init`` prompts, ``serve`` runs a server, ``host-token`` manages the HTTP
surface's tokens and ``docs`` reads every installed plugin's topics).
"""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import click

import botcore
from botcore.host_cli import CatalogGroup, CliShape, catalog_command, json_requested

_SUPPORTED_LANGUAGES = ["python", "typescript", "rust"]

# ── Helpers ──────────────────────────────────────────────────────────────────


def _run_async(coro: Any) -> Any:
    """Bridge async commands to sync Click handlers."""
    import asyncio

    try:
        return asyncio.run(coro)
    except RuntimeError as exc:
        if "cannot be called from a running event loop" in str(exc):
            click.secho(
                "Error: botcore CLI cannot run inside an existing event loop "
                "(e.g. Jupyter). Use the Python API directly instead.",
                fg="red",
                err=True,
            )
            sys.exit(1)
        raise


def _is_json(ctx: click.Context) -> bool:
    """Check if JSON output is requested on this command or any enclosing Click group."""
    return json_requested(ctx)


def _to_dict(result: Any) -> Any:
    """Normalize an afd ``CommandResult`` (Pydantic model) to a plain dict."""
    if hasattr(result, "model_dump"):
        return result.model_dump(mode="json", exclude_none=True)
    return result


def _is_error(result: Any) -> bool:
    """True for a failed CommandResult (``success: False``) or a legacy error dict."""
    if not isinstance(result, dict):
        return False
    return result.get("success") is False or result.get("status") == "error"


def _format_result(result: Any, json_mode: bool) -> None:
    """Format a CommandResult for output and set exit code."""
    result = _to_dict(result)
    failed = _is_error(result)
    if json_mode:
        click.echo(json.dumps(result, indent=2, default=str))
        if failed:
            sys.exit(1)
        return
    if not isinstance(result, dict):
        click.echo(result)
        return
    if failed:
        err = result.get("error", "unknown")
        suggestion = result.get("suggestion")
        if isinstance(err, dict):
            code, message = err.get("code"), err.get("message", "unknown")
            suggestion = err.get("suggestion") or suggestion
            err = f"{code}: {message}" if code else message
        click.secho(f"Error: {err}", fg="red", err=True)
        if suggestion:
            click.secho(f"  Hint: {suggestion}", fg="yellow", err=True)
        sys.exit(1)
    data = result.get("data")
    if data is not None:
        click.echo(json.dumps(data, indent=2, default=str))
    else:
        click.echo(json.dumps(result, indent=2, default=str))


# ── TOML generation ─────────────────────────────────────────────────────────

_EXTENSION_EXTRAS = {
    "agents": "lushly-botcore-agents",
    "llm": "lushly-botcore-llm",
    "memory": "lushly-botcore-memory",
}


def _generate_toml(language: str | None, tools: dict[str, str]) -> str:
    """Generate a botcore.toml config file."""
    lines = ["# botcore configuration", "# https://github.com/lushly-dev/botcore", ""]

    if language:
        lines.append(f'language = "{language}"')
    if tools.get("linter"):
        lines.append(f'linter = "{tools["linter"]}"')
    if tools.get("test_runner"):
        lines.append(f'test_runner = "{tools["test_runner"]}"')
    if tools.get("formatter"):
        lines.append(f'formatter = "{tools["formatter"]}"')

    lines.append("")
    lines.append("[skills]")
    lines.append('source_dir = ".claude/skills"')
    lines.append("")

    return "\n".join(lines)


def _select_extensions(
    non_interactive: bool,
    *,
    with_agents: bool = False,
    with_llm: bool = False,
    with_memory: bool = False,
) -> list[str]:
    """Resolve extension selections from flags or interactive prompts."""
    if non_interactive:
        flags = {"agents": with_agents, "llm": with_llm, "memory": with_memory}
        return [name for name, enabled in flags.items() if enabled]
    selected: list[str] = []
    for ext_name in _EXTENSION_EXTRAS:
        if click.confirm(f"Include {ext_name} extension?", default=False):
            selected.append(ext_name)
    return selected


# ── Shared option ────────────────────────────────────────────────────────────

_json_option = click.option(
    "--json",
    "json_mode",
    is_flag=True,
    default=False,
    help="Output as JSON",
)

# ── CLI Group ────────────────────────────────────────────────────────────────


@click.group(
    cls=CatalogGroup,
    entries=lambda: _entries(None),
    build=lambda cli_name, command: _build_command(cli_name, command),
)
@click.version_option(version=botcore.__version__, prog_name="botcore")
@_json_option
@click.pass_context
def cli(ctx: click.Context, json_mode: bool) -> None:
    """botcore — shared bot infrastructure for config, plugins, and commands."""
    ctx.ensure_object(dict)
    ctx.obj["json"] = json_mode

    # No plugin loads: each subcommand runs on a host built with no plugins, so a broken
    # installed plugin cannot break `disk-reclaim` (#1792, #1795).


# ── init ─────────────────────────────────────────────────────────────────────


@cli.command()
@click.option("--non-interactive", is_flag=True, default=False, help="Accept all defaults")
@click.option(
    "--language",
    "-l",
    default=None,
    type=click.Choice(_SUPPORTED_LANGUAGES, case_sensitive=False),
    help="Override detected language",
)
@click.option("--no-skills", is_flag=True, default=False, help="Skip skill seeding")
@click.option("--force", is_flag=True, default=False, help="Overwrite existing botcore.toml")
@click.option("--with-agents", is_flag=True, default=False, help="Include agents extension info")
@click.option("--with-llm", is_flag=True, default=False, help="Include LLM extension info")
@click.option("--with-memory", is_flag=True, default=False, help="Include memory extension info")
@_json_option
@click.pass_context
def init(
    ctx: click.Context,
    non_interactive: bool,
    language: str | None,
    no_skills: bool,
    force: bool,
    with_agents: bool,
    with_llm: bool,
    with_memory: bool,
    **_kwargs: Any,
) -> None:
    """Initialize a botcore project with config and skills."""
    from pathlib import Path

    from botcore.config import _TOOL_DEFAULTS
    from botcore.utils.workspace import detect_language, find_workspace

    json_out = _is_json(ctx)
    ws = find_workspace() or Path.cwd()
    config_path = ws / "botcore.toml"

    # Check for existing config
    if config_path.exists() and not force:
        if json_out:
            click.echo(
                json.dumps(
                    {
                        "status": "skipped",
                        "config_path": str(config_path),
                        "reason": "already exists (use --force to overwrite)",
                    },
                    indent=2,
                )
            )
        else:
            click.echo(f"botcore.toml already exists at {config_path}")
            click.echo("Use --force to overwrite.")
        return

    # Detect language
    detected = detect_language(ws)
    lang: str | None
    if language:
        lang = language
    elif non_interactive:
        lang = detected
    else:
        default_lang = detected or "python"
        lang = click.prompt(
            "Detected language",
            default=default_lang,
            type=click.Choice(_SUPPORTED_LANGUAGES, case_sensitive=False),
        )

    tools = _TOOL_DEFAULTS.get(lang, {}) if lang else {}

    # Extension preferences
    extensions_selected = _select_extensions(
        non_interactive,
        with_agents=with_agents,
        with_llm=with_llm,
        with_memory=with_memory,
    )

    # Generate config
    toml_content = _generate_toml(lang, tools)
    config_path.write_text(toml_content, encoding="utf-8")

    # Seed skills
    skills_seeded = 0
    if not no_skills:
        from botcore.commands.skill.seed import skill_seed

        try:
            result = _to_dict(_run_async(skill_seed()))
            if isinstance(result, dict) and not _is_error(result):
                data = result.get("data") or {}
                skills_seeded = len(data.get("seeded", []))
        except Exception as exc:
            if not json_out:
                click.secho(f"  Warning: skill seeding failed: {exc}", fg="yellow", err=True)

    # Extension install commands
    extensions_available = {name: f"pip install {pkg}" for name, pkg in _EXTENSION_EXTRAS.items()}

    if json_out:
        click.echo(
            json.dumps(
                {
                    "status": "success",
                    "config_path": str(config_path),
                    "language": lang,
                    "skills_seeded": skills_seeded,
                    "extensions_selected": extensions_selected,
                    "extensions_available": extensions_available,
                },
                indent=2,
            )
        )
    else:
        click.secho(f"Created {config_path}", fg="green")
        click.echo(f"  Language: {lang or 'none detected'}")
        if tools:
            click.echo(f"  Linter: {tools.get('linter', 'none')}")
            click.echo(f"  Test runner: {tools.get('test_runner', 'none')}")
            click.echo(f"  Formatter: {tools.get('formatter', 'none')}")
        if skills_seeded:
            click.echo(f"  Skills seeded: {skills_seeded}")

        if extensions_selected:
            click.echo("\nTo install selected extensions:")
            for ext in extensions_selected:
                click.echo(f"  pip install {_EXTENSION_EXTRAS[ext]}")

        click.echo("\nNext steps:")
        click.echo("  botcore serve    # Start MCP server")
        click.echo("  botcore info     # Show workspace info")


# ── serve ────────────────────────────────────────────────────────────────────


@cli.command()
@click.option("--name", default="botcore", help="Server name")
@click.option(
    "--transport",
    default="stdio",
    type=click.Choice(["stdio", "sse"], case_sensitive=False),
    help="Transport: stdio. sse is refused, since the server runs any Python its client sends",
)
def serve(name: str, transport: str) -> None:
    """Start the trusted-local botcore MCP server over stdio.

    Its run tool executes any Python its client sends, with your permissions, so it serves only
    the client that started it, over stdio. To serve commands over HTTP, serve a managed host
    with botcore.host_http (create_host_http_app, run with serve_hosts) and bearer tokens from
    `botcore host-token issue` (docs/host-composition.md).
    """
    if transport.lower() != "stdio":
        click.secho(
            "Error: botcore serve runs any Python its client sends, so it serves only over stdio, "
            "to the client that started it. To serve commands over HTTP, serve a managed "
            "host with botcore.host_http (create_host_http_app, run with serve_hosts), which "
            "checks bearer tokens from `botcore host-token issue` (docs/host-composition.md).",
            fg="red",
            err=True,
        )
        sys.exit(2)
    try:
        from botcore.server import create_mcp_server

        server = create_mcp_server(name, version=botcore.__version__)
        server.run(transport=transport)
    except ImportError:
        click.secho(
            "Error: MCP dependencies not installed. Run: pip install 'lushly-botcore[mcp]'",
            fg="red",
            err=True,
        )
        sys.exit(1)
    except KeyboardInterrupt:
        pass


# ── host-token ───────────────────────────────────────────────────────────────


@cli.group("host-token")
def host_token() -> None:
    """Issue, list and revoke bearer tokens for a host served over HTTP.

    Run on the serving machine as the operator. The store holds only each token's digest;
    an issued token is printed once.
    """


_store_option = click.option(
    "--store",
    "store",
    required=True,
    type=click.Path(dir_okay=False, path_type=Path),
    help="The token store file the server reads",
)


@host_token.command("issue")
@_store_option
@click.option("--route", required=True, help="The one route the token opens")
@click.option(
    "--kind", required=True, type=click.Choice(["human", "agent", "service"]), help="Actor kind"
)
@click.option("--actor", "actor_id", required=True, help="Actor id, such as lane@<host>")
@click.option("--label", default=None, help="A readable name for the actor")
def host_token_issue(store: Path, route: str, kind: str, actor_id: str, label: str | None) -> None:
    """Issue a token; prints it once."""
    from botcore.host_tokens import TokenStore

    record, secret = TokenStore(store).issue(route, kind, actor_id, label)
    click.echo(json.dumps({**record.public(), "token": secret}, indent=2))


@host_token.command("list")
@_store_option
def host_token_list(store: Path) -> None:
    """List tokens without their secrets."""
    from botcore.host_tokens import TokenStore

    click.echo(json.dumps([r.public() for r in TokenStore(store).list()], indent=2))


@host_token.command("revoke")
@_store_option
@click.argument("token_id")
def host_token_revoke(store: Path, token_id: str) -> None:
    """Revoke TOKEN_ID; the server refuses it from its next call."""
    from botcore.host_tokens import TokenStore

    record = TokenStore(store).revoke(token_id)
    if record is None:
        click.secho(f"No token {token_id}", fg="red", err=True)
        sys.exit(1)
    click.echo(json.dumps(record.public(), indent=2))


# ── Commands, generated from the host catalog ────────────────────────────────
#
# Every core command is a subcommand, made from its row in the catalog of the host the
# CLI builds (build_host with every core command, trusted-local, on the workspace), and
# each call runs through that host's policy. A shape keeps a spelling people and scripts
# already use, or says what a schema cannot.


def _render_disk_report(result: Any, json_mode: bool, arguments: dict[str, Any]) -> None:
    rendered = _to_dict(result)
    if (
        arguments.get("unclassified")
        and not json_mode
        and isinstance(rendered, dict)
        and not _is_error(rendered)
        and isinstance(rendered.get("data"), dict)
    ):
        from botcore.commands.disk.unclassified import format_unclassified_summary

        click.echo(format_unclassified_summary(rendered["data"]))
        return
    _format_result(result, json_mode)


def _pr_wait_events(json_mode: bool, _arguments: dict[str, Any]) -> dict[str, Any]:
    def emit_line(event: dict[str, Any]) -> None:
        if not json_mode:
            suffix = f" {event['url']}" if event.get("url") else ""
            click.echo(f"{event['message']}{suffix}")

    return {"on_event": emit_line}


def _render_pr_wait(result: Any, json_mode: bool, _arguments: dict[str, Any]) -> None:
    normalized = _to_dict(result)
    if json_mode:
        click.echo(json.dumps(normalized, indent=2, default=str))
        if _is_error(normalized):
            sys.exit(1)
        sys.exit(int((normalized.get("data") or {}).get("exit_code", 0)))
    if _is_error(normalized):
        _format_result(normalized, False)
        return
    data = normalized.get("data") or {}
    click.echo(f"{data.get('repo', '')}#{data.get('number', '')}: {data.get('outcome', 'done')}")
    sys.exit(int(data.get("exit_code", 0)))


def _form_fields(fields: Any) -> dict[str, str]:
    """``cdp fill-form``'s JSON object of selector to value, each value as text."""
    if not isinstance(fields, dict):
        raise click.BadParameter(
            """Pass a JSON object of selector to value, such as '{"#name": "Ada"}'""",
            param_hint="FIELDS",
        )
    return {str(selector): str(value) for selector, value in fields.items()}


_REPO_SLUG = {"repo": "Repository slug (owner/name)"}
_CHECKOUT = {"repo": "The repository's checkout (default: the one holding the working directory)"}
_CHANGESET_TYPES = ["added", "changed", "deprecated", "removed", "fixed", "security"]

#: Spellings the catalog cannot derive, by command. Flags and arguments not named here
#: come from each command's input schema: ``--kebab-name`` options, required inputs as
#: arguments.
SHAPES: dict[str, CliShape] = {
    "info_workspace": CliShape(aliases=("info",)),
    "skill_lint_spec": CliShape(
        name="skill-lint",
        aliases=("skill-lint-spec",),
        arguments=("path",),
        # Lint the working directory, as before, not the workspace the host targets.
        inject=lambda _json, arguments: {} if "path" in arguments else {"path": os.getcwd()},
    ),
    "skill_lint": CliShape(name="skill-lint-workspace"),
    "skill_seed": CliShape(
        help={"update": "Update existing managed skills", "dry_run": "Show what would be done"}
    ),
    "skill_list": CliShape(help={"show_source": "Show skill source info"}),
    "skill_usage_collect": CliShape(
        help={
            "since_days": "Re-read this many days instead of continuing from the last collection",
            "t3_store": "Read this T3 Code store, not this machine's (needs --machine)",
            "machine": "The machine a copied store came from",
            "rebuild": "Read everything again and replace what an older botcore recognised",
        }
    ),
    "skill_usage_report": CliShape(
        help={
            "days": "Days to report",
            "project": "Only this project (owner/name, or its name)",
            "harness": "Only this harness: claude or codex",
            "skill": "Only this skill",
            "agent": "Only loads by main, delegate or subagent",
            "ending_days_ago": "End the window this many days ago, to compare two periods",
            "limit": "Skills to list",
        }
    ),
    "skill_usage_triggers": CliShape(help={"days": "Days to report", **_CHECKOUT}),
    "skill_usage_effect": CliShape(help={"days": "Days to report", **_CHECKOUT}),
    "gate_outcome_collect": CliShape(
        options={"sources": ("--source",)},
        types={"since_days": click.IntRange(1, 365), "requests": click.IntRange(1, 5000)},
        help={
            "since_days": "Whole UTC days to collect, today included: 1 to 365",
            "sources": "What to read; repeat for several. ci (the Actions runs), main (the "
            "fix commits and reverts on the default branch, and the issues they close), reviews "
            "(merged pull requests' findings and this machine's proofs) and runs (this machine's "
            "local pnpm verify runs). Default: ci",
            "requests": "The most GitHub requests to make: 1 to 5000. It also stops when the "
            "account's hourly allowance is down to half",
            "rebuild": "Ask GitHub again for everything in the window, whatever the record holds",
        },
    ),
    "gate_outcome_replay": CliShape(
        options={"paths": ("--path",), "events": ("--event",)},
        types={
            "days": click.IntRange(1, 365),
            "events": click.Choice(
                ["pull_request", "merge_group", "schedule", "push", "workflow_dispatch"]
            ),
        },
        help={
            "workflow": "Workflow file (such as shed.yml) or display name",
            "days": "Whole UTC days to replay, ending today: 1 to 365",
            "job": "Optional job id or name in the workflow",
            "paths": "Proposed pull_request.paths glob filter; repeat for several",
            "events": "Proposed trigger event; repeat for several",
            "from_branch": "Read the proposed trigger/event change from the working tree vs tip",
            "decision_out": "Path inside the repository to draft a format-2 decision JSON file",
        },
    ),
    "gate_outcome_report": CliShape(
        options={"due": ("--due/--not-due",)},
        types={
            "days": click.IntRange(1, 365),
            "ending_days_ago": click.IntRange(0, 365),
            "compare_ending_days_ago": click.IntRange(0, 365),
            "by": click.Choice(["workflow", "check", "area", "class", "decision", "test-file"]),
            "where": click.Choice(
                ["pull_request", "merge_group", "schedule", "push", "workflow_dispatch", "local"]
            ),
            "sort": click.Choice(["minutes", "failed", "runs"]),
            "limit": click.IntRange(1, 75),
        },
        help={
            "days": "Whole UTC days in the window: 1 to 365",
            "ending_days_ago": "The window's last day is this many days before today: 0 to 365",
            "compare_ending_days_ago": "Compare with a second window of the same length whose last "
            "day is this many days before today: 0 to 365",
            "by": "Rows by workflow, by check (a step of a job, a command of a hook group "
            "step, or a local verify step), by area (fix commits on the default branch by unit), "
            "by class (review findings and escapes), by decision (decision files at the tip), or "
            "by test-file (per-file cost per week, runs, real catches and costly-and-quiet list)",
            "where": "Only runs of this event (local goes with --by check or --by test-file); "
            "default: every CI event (and local with --by check or --by test-file)",
            "workflow": "Only this workflow, by its name or its file",
            "check": "Only this check, by its id as written: '<workflow file> / <job> / <step>' "
            "with ' / <command>' inside a hook group step (with --by check or --by test-file)",
            "area": "Only this area: a unit's folder (packages/core) or repository "
            "(and 'several' with --by area)",
            "test_file": "Only this test file path (with --by test-file)",
            "costly_minutes_per_week": "Override [gate_outcome] costly_minutes_per_week "
            "(default 5.0 min/week, with --by test-file)",
            "quiet_min_runs": "Override [gate_outcome] quiet_min_runs "
            "(default 20 runs, with --by test-file)",
            "base": "Git ref to compare branch test changes against for when-it-runs and "
            "per-merge budget checks (with --by test-file)",
            "per_merge_budget_minutes": "Override [gate_outcome] per_merge_budget_minutes "
            "(default 15.0 min, with --by test-file)",
            "slow_new_test_seconds": "Override [gate_outcome] slow_new_test_seconds "
            "(default 10.0s/run, with --by test-file)",
            "finding_class": "The plan's filter for --by class",
            "decision": "The plan's filter for --by class and decision",
            "pull_request": "The plan's filter for --by class",
            "due": "The plan's filter for --by decision",
            "sort": "Row order, largest first",
            "limit": "Rows to give: 1 to 75",
        },
    ),
    "disk_report": CliShape(
        options={"budget_seconds": ("--budget", "--budget-seconds")},
        help={
            "repo": "Report one repository instead of the registered ones",
            "unclassified": "List ignored paths no [disk] pattern covers",
            "budget_seconds": "Seconds to spend measuring before reporting what is left unmeasured",
        },
        render=_render_disk_report,
    ),
    "disk_reclaim": CliShape(
        options={"budget_seconds": ("--budget", "--budget-seconds")},
        types={"tier": click.IntRange(0, 2)},
        help={
            "tier": "0: caches and aged folders; 1: also idle build output; 2: also finished "
            "worktrees",
            "include_restorable": "With --tier 2, also remove worktrees that hold nothing "
            "unique but have not landed",
            "apply": "Carry out the plan (default: dry run)",
            "repo": "Reclaim one repository instead of the registered ones",
            "pressure": "Act as if a watched volume were low on space",
            "budget_seconds": "Seconds to spend measuring before planning",
        },
    ),
    "disk_setup": CliShape(
        options={
            "repos": ("--repo",),
            "install_schedule": ("--schedule/--no-schedule",),
            "remove_landed": ("--remove-landed/--keep-landed",),
        },
        help={
            "uninstall": "Remove the scheduled job (settings and receipts stay)",
            "repos": "Also register this repository",
            "install_schedule": "Install the job (--no-schedule writes the settings only)",
            "remove_landed": "Let the job remove finished worktrees (tier 2); off unless asked",
        },
    ),
    "disk_remove_proof": CliShape(
        arguments=("path",),
        help={"repo": "The repository: without PATH, remove its cut-off proofs' worktrees"},
    ),
    "disk_keep": CliShape(
        help={"until": "YYYY-MM-DD; 14 days from today by default", "reason": "Why it is kept"}
    ),
    # This process is the run's own: a step that only waits is left behind when it ends.
    "disk_run": CliShape(
        hidden=("own_process",),
        inject=lambda _json, _arguments: {"own_process": True},
        help={"force": "Reclaim now even if not due"},
    ),
    "changeset_create": CliShape(
        arguments=(),
        options={"change_type": ("--type",), "description": ("--description", "-d")},
        types={"change_type": click.Choice(_CHANGESET_TYPES, case_sensitive=False)},
        help={"change_type": "Type of change", "description": "Changelog entry text"},
    ),
    "changeset_consume": CliShape(
        options={"version": ("--version", "-v")},
        help={"version": "Version string (e.g. 1.2.0)"},
    ),
    "dev_snapshot": CliShape(
        help={
            "base": "Git ref or SHA for diff-size stats (default: HEAD)",
            "compare_to": "Prior dev-snapshot JSON string or 64-char sha256 digest",
            "path": "Directory inside the target git checkout",
        }
    ),
    # The proof runs it from Node with the log on standard input: read it there when no
    # --file names one. A relative --file is the shell's, not the host target's.
    "failing_tests_read": CliShape(
        options={"path": ("--file",)},
        hidden=("text",),
        inject=lambda _json, arguments: {} if "path" in arguments else _stdin_log(),
        convert={"path": os.path.abspath},
        help={
            "path": "The log to read; default: standard input",
            "exit_code": "The run's exit code: 0 gives no other reason, and another with "
            "nothing named says the run failed for a reason its log does not show",
        },
    ),
    "pr_status": CliShape(arguments=("pr",), help=_REPO_SLUG),
    "pr_drift": CliShape(
        arguments=("pr",),
        help={
            **_REPO_SLUG,
            "fetch": "Fetch origin's base ref before inspecting (default: read-only, no fetch)",
            "after_rebase_from": "Pre-rebase head SHA to summarize with git range-diff",
            "scan_overlapping_prs": "Recent open/merged PRs to scan for overlapping files "
            "(0 skips)",
        },
    ),
    "pr_wait": CliShape(
        arguments=("pr",),
        options={"timeout_seconds": ("--timeout",)},
        hidden=("on_event",),
        inject=_pr_wait_events,
        render=_render_pr_wait,
        help={
            **_REPO_SLUG,
            "until": "Condition to wait for",
            "interval": "Seconds between polls",
            "max_polls": "Stop after at most this many polls",
            "persist_state": "Hold a cross-platform single-instance lock and save event "
            "watermarks on disk",
        },
    ),
    "cdp_close_page": CliShape(arguments=("index",)),
    "cdp_fill_form": CliShape(convert={"fields": _form_fields}),
    "cdp_trace_summary": CliShape(options={"top_slices_limit": ("--top-limit",)}),
}

#: Commands left off the CLI: research_stream yields chunks rather than returning a
#: CommandResult, which no host surface serves yet.
_OFF_CLI = frozenset({"research_stream"})
_CDP_PREFIX = "cdp_"
#: Host commands served by every ``build_host`` host (must match ``botcore.host.HOST_COMMANDS``).
_HOST_COMMANDS = ("info_catalog", "info_docs")
#: Additional core commands a command invokes through the serving host's DirectClient.
_COMMAND_DEPENDENCIES: dict[str, tuple[str, ...]] = {
    "docs_preflight": ("docs_check_changelog", "docs_check_agents"),
}


def _stdin_log() -> dict[str, Any]:
    """The log on standard input, for failing-tests-read without --file. A terminal gives
    none, so the command refuses with its own INVALID_INPUT result, as JSON under --json."""
    if sys.stdin.isatty():
        return {}
    return {"text": sys.stdin.buffer.read().decode("utf-8", errors="replace")}


def cli_commands() -> tuple[str, ...]:
    """The core commands the CLI's host admits: every command with a policy."""
    from botcore import commands

    return tuple(commands.__all__)


def _real_handler(command: str) -> Callable[..., Any]:
    """Load the defining handler for ``command``, without importing unrelated commands.

    Reads the defining module directly so test patches on ``botcore.commands.<name>`` do
    not obscure the real command's CLI signature and options.
    """
    if command in _HOST_COMMANDS:
        import botcore.host as host_module

        handler: Callable[..., Any] = getattr(host_module, command)
        return handler
    from botcore.commands import load_command

    return load_command(command)


def _entries(group: str | None) -> dict[str, str]:
    """Each generated subcommand name in ``group`` (``None`` for the top level)."""
    names = (*cli_commands(), *_HOST_COMMANDS)
    entries: dict[str, str] = {}
    for command in names:
        if command in _OFF_CLI or command.startswith(_CDP_PREFIX) != (group == "cdp"):
            continue
        shape = SHAPES.get(command, CliShape())
        for cli_name in (shape.cli_name(command, _CDP_PREFIX), *shape.aliases):
            entries[cli_name] = command
    return entries


def _build_command(cli_name: str, command: str) -> click.Command:
    from botcore.host_inputs import describe_inputs

    handler = _real_handler(command)
    description, input_schema = describe_inputs(handler)
    row = {"name": command, "description": description, "input_schema": input_schema}
    shape = SHAPES.get(command, CliShape())
    built = catalog_command(row, handler, _invoke, shape, name=cli_name)
    built.hidden = cli_name in shape.aliases  # An alias works but is not listed twice.
    return built


def _cli_host(command: str | None = None) -> Any:
    """The host a CLI call runs on: trusted-local, loading only the command being run.

    ``info_catalog`` admits every core command so its catalog matches the full CLI;
    ``docs_preflight`` also admits the checks its pipeline calls through the serving host.
    Its target is the workspace, the nearest folder above the working directory with a
    workspace marker, as ``find_workspace()`` gives it outside a host; its worktree is the
    nearest folder at or above that holding ``.git``, so a command that reads the worktree
    (docs-lint's link boundary) sees the repository, not only the unit.
    """
    from botcore.context import ExecutionContext
    from botcore.host import build_host
    from botcore.utils.workspace import find_workspace

    target = (find_workspace() or Path.cwd()).resolve()
    worktree = next(
        (folder for folder in (target, *target.parents) if (folder / ".git").exists()), target
    )
    context = ExecutionContext(worktree, target, profile="trusted-local")
    if command is None or command == "info_catalog":
        selected: tuple[str, ...] = cli_commands()
    elif command in _HOST_COMMANDS:
        selected = ()
    else:
        selected = (command, *_COMMAND_DEPENDENCIES.get(command, ()))
    return build_host(
        "botcore",
        context,
        core_commands=selected,
        include_docs=command is None or command in _HOST_COMMANDS,
    )


def _invoke(command: str, arguments: dict[str, Any], json_mode: bool, shape: CliShape) -> None:
    from afd import error

    try:
        host = _cli_host(command)
    except Exception as exc:  # A workspace config that fails to load, for one.
        _format_result(
            error(
                "HOST_UNAVAILABLE",
                f"botcore could not build its host here: {exc}",
                suggestion="Fix the workspace's botcore configuration (botcore.toml or "
                "[tool.botcore] in pyproject.toml), or run from another folder",
            ),
            json_mode,
        )
        return
    # A path the operator types is relative to their shell, not the workspace root.
    for key in host.policy(command).paths:
        value = arguments.get(key)
        if isinstance(value, str):
            arguments[key] = os.path.abspath(value)
        elif isinstance(value, list):
            arguments[key] = [os.path.abspath(item) for item in value]
    if shape.inject is not None:
        arguments.update(shape.inject(json_mode, arguments))
    result = _run_async(host.execute(command, arguments))
    if shape.render is not None:
        shape.render(result, json_mode, arguments)
        return
    _format_result(result, json_mode)
    quality = (_to_dict(result).get("metadata") or {}).get("quality") or {}
    if quality.get("status", "passed") != "passed":
        sys.exit(1)


@click.group(
    "cdp",
    cls=CatalogGroup,
    entries=lambda: _entries("cdp"),
    build=_build_command,
)
@_json_option
def cdp_group(**_kwargs: Any) -> None:
    """Drive Chromium over Chrome DevTools Protocol (requires ``lushly-botcore[cdp]``)."""


cli.add_command(cdp_group)

from botcore.cli_docs import docs_command  # noqa: E402

cli.add_command(docs_command)
