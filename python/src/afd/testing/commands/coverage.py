"""
scenario-coverage command.

Analyzes test coverage of JTBD scenarios against known commands.

Port of packages/testing/src/commands/coverage.ts
"""

from __future__ import annotations

import os
from typing import Any

from afd.core.metadata import Warning
from afd.core.result import CommandResult, error, success
from afd.testing.commands._files import find_scenario_files, project_root, resolve_inside
from afd.testing.scenarios.coverage import scenario_coverage
from afd.testing.scenarios.parser import parse_scenario_file


def scenario_coverage_cmd(
    input: dict[str, Any] | None = None,
    *,
    root: str | os.PathLike[str] | None = None,
) -> CommandResult[Any]:
    """Analyze test coverage of JTBD scenarios against known commands.

    ``directory`` must stay inside ``root`` (default: the current working
    directory). ``..`` segments, absolute paths and symlinks that leave
    ``root`` are refused.

    Input:
            directory: str - Directory containing scenarios
            known_commands: list[str] - Commands that should be tested
            known_errors: list[str] - Error codes that should be tested
            format: str - Output format (json, terminal, markdown)

    Returns:
            CommandResult with coverage data.
    """
    params = input or {}
    directory = params.get("directory", "./scenarios")
    known_commands = params.get("known_commands") or params.get("knownCommands")
    known_errors = params.get("known_errors") or params.get("knownErrors")
    output_format = params.get("format", "json")

    base = project_root(root)
    scenario_dir = (
        resolve_inside(directory, base) if isinstance(directory, (str, os.PathLike)) else None
    )
    if scenario_dir is None:
        return error(
            "VALIDATION_ERROR",
            f"Scenario directory is outside the project root: {str(directory)[:200]}",
            suggestion="Use a directory inside the project, such as ./scenarios.",
            details={"field": "directory"},
        )

    # Discover and parse scenarios
    files = [
        str(resolved)
        for path in find_scenario_files(str(scenario_dir))
        if (resolved := resolve_inside(path, base)) is not None
    ]
    parsed_scenarios = []
    parse_errors: list[dict[str, str]] = []
    for filepath in files:
        result = parse_scenario_file(filepath)
        if result.success:
            parsed_scenarios.append((result.scenario, filepath))
        else:
            parse_errors.append({"path": filepath, "error": result.error})

    if not parsed_scenarios and not parse_errors and not known_commands:
        return error(
            "NOT_FOUND",
            f"No scenario files found in {directory}",
            suggestion="Check that the directory contains .scenario.yaml files or provide knownCommands.",
        )

    # Calculate coverage
    report = scenario_coverage(
        parsed_scenarios,
        known_commands=known_commands,
        known_errors=known_errors,
    )

    # Format output
    formatted_output = ""
    if output_format == "terminal":
        formatted_output = _format_terminal(report)
    elif output_format == "markdown":
        formatted_output = _format_markdown(report)

    summary = report.summary

    reasoning = (
        f"Analyzed {summary.total_scenarios} scenario(s) "
        f"covering {summary.commands_tested} command(s)."
    )
    if parse_errors:
        reasoning += f" {len(parse_errors)} file(s) could not be parsed."

    warnings = (
        [Warning(code="PARSE_ERROR", message=f"{e['path']}: {e['error']}") for e in parse_errors]
        if parse_errors
        else None
    )

    return success(
        {
            "summary": {
                "total_scenarios": summary.total_scenarios,
                "total_steps": summary.total_steps,
                "commands_tested": summary.commands_tested,
                "commands_known": summary.commands_known,
                "commands_coverage": summary.commands_coverage,
                "commands_untested": summary.commands_untested,
                "errors_tested": summary.errors_tested,
                "errors_known": summary.errors_known,
                "errors_coverage": summary.errors_coverage,
                "errors_untested": summary.errors_untested,
                "jobs_count": summary.jobs_count,
                "jobs_names": summary.jobs_names,
            },
            "command_coverage": [
                {
                    "command": c.command,
                    "scenario_count": c.scenario_count,
                    "step_count": c.step_count,
                    "used_in": c.used_in,
                    "has_error_tests": c.has_error_tests,
                }
                for c in report.command_coverage
            ],
            "error_coverage": [
                {
                    "error_code": e.error_code,
                    "scenario_count": e.scenario_count,
                    "tested_in": e.tested_in,
                }
                for e in report.error_coverage
            ],
            "job_coverage": [
                {
                    "job": j.job,
                    "scenario_count": j.scenario_count,
                    "tags": j.tags,
                    "avg_steps": j.avg_steps,
                }
                for j in report.job_coverage
            ],
            "parse_errors": parse_errors,
            "formatted_output": formatted_output,
        },
        reasoning=reasoning,
        confidence=0.95,
        warnings=warnings,
    )


def _format_terminal(report: Any) -> str:
    s = report.summary
    lines: list[str] = [
        "\nCoverage Report",
        "===============",
        f"  Scenarios: {s.total_scenarios}",
        f"  Steps: {s.total_steps}",
        f"  Commands tested: {s.commands_tested}",
    ]
    if s.commands_known is not None:
        pct = f"{s.commands_coverage:.1f}%" if s.commands_coverage is not None else "N/A"
        lines.append(f"  Commands coverage: {pct} ({s.commands_tested}/{s.commands_known})")
    if s.commands_untested:
        lines.append(f"  Untested: {', '.join(s.commands_untested)}")
    return "\n".join(lines)


def _format_markdown(report: Any) -> str:
    s = report.summary
    lines: list[str] = [
        "# Coverage Report",
        "",
        "## Summary",
        f"- **Scenarios**: {s.total_scenarios}",
        f"- **Steps**: {s.total_steps}",
        f"- **Commands tested**: {s.commands_tested}",
    ]
    if s.commands_known is not None:
        pct = f"{s.commands_coverage:.1f}%" if s.commands_coverage is not None else "N/A"
        lines.append(f"- **Coverage**: {pct}")
    if s.commands_untested:
        lines.append(f"- **Untested**: {', '.join(s.commands_untested)}")
    return "\n".join(lines)
