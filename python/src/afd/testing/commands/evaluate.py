"""
scenario-evaluate command.

Executes JTBD scenarios and returns detailed test results.

Port of packages/testing/src/commands/evaluate.ts
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from afd.core.result import CommandResult, error, success
from afd.testing.commands._files import (
    SCENARIO_SUFFIXES,
    find_scenario_files,
    project_root,
    resolve_inside,
)
from afd.testing.scenarios.executor import InProcessExecutor, InProcessExecutorConfig
from afd.testing.scenarios.parser import parse_scenario_file
from afd.testing.scenarios.types import (
    Scenario,
    ScenarioError,
    ScenarioResult,
    TestReport,
    calculate_summary,
)

logger = logging.getLogger("afd.testing")


async def scenario_evaluate(
    input: dict[str, Any] | None = None,
    *,
    root: str | os.PathLike[str] | None = None,
) -> CommandResult[Any]:
    """Execute JTBD scenarios and return detailed test results.

    ``directory`` and ``scenarios`` must stay inside ``root`` (default: the
    current working directory), and explicit scenario files must be
    ``*.scenario.yaml`` or ``*.scenario.yml``: an agent cannot make the
    evaluator read or run files elsewhere.

    Input:
            handler: Callable - Command handler function (required for execution)
            directory: str - Directory containing scenarios
            scenarios: list[str] - Specific scenario files to run
            tags: list[str] - Filter by tags
            job: str - Filter by job pattern
            fail_fast: bool - Stop on first failure (default: False)
            concurrency: int - Parallel execution limit (default: 1)
            format: str - Output format (json, terminal, markdown)
            timeout: int - Per-scenario timeout in ms
            title: str - Report title

    Returns:
            CommandResult with test report data.
    """
    params = input or {}
    handler = params.get("handler")
    directory = params.get("directory", "./scenarios")
    scenario_files = params.get("scenarios")
    tags_filter = params.get("tags")
    job_filter = params.get("job")
    fail_fast = params.get("fail_fast", params.get("stopOnFailure", False))
    concurrency = params.get("concurrency", 1)
    output_format = params.get("format", "json")
    timeout = params.get("timeout")
    title = params.get("title", "JTBD Scenario Report")

    if not handler:
        return error(
            "HANDLER_NOT_CONFIGURED",
            "No command handler configured for scenario evaluation",
            suggestion="Provide a 'handler' function in the input.",
        )

    if (
        isinstance(concurrency, bool)
        or not isinstance(concurrency, (int, float))
        or concurrency < 1
    ):
        return error(
            "VALIDATION_ERROR",
            f"Invalid concurrency: {concurrency!r}",
            suggestion="Pass 'concurrency' as a positive integer (default: 1).",
        )
    concurrency = int(concurrency)

    if timeout is not None and (
        isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0
    ):
        return error(
            "VALIDATION_ERROR",
            f"Invalid timeout: {timeout!r}",
            suggestion="Pass 'timeout' as a positive number of milliseconds, or omit it.",
        )

    # Discover scenario files, inside the project root only.
    base = project_root(root)
    if scenario_files:
        if not isinstance(scenario_files, list) or not all(
            isinstance(f, str) for f in scenario_files
        ):
            return error(
                "VALIDATION_ERROR",
                "'scenarios' must be a list of file paths",
                suggestion="Pass scenario file paths relative to the project root.",
            )
        resolved_paths: list[Path] = []
        for scenario_file in scenario_files:
            resolved = resolve_inside(scenario_file, base)
            if not scenario_file.endswith(SCENARIO_SUFFIXES) or resolved is None:
                return error(
                    "VALIDATION_ERROR",
                    f"Not a scenario file inside the project root: {scenario_file[:200]}",
                    suggestion=(
                        "Pass *.scenario.yaml files inside the project, "
                        "or use 'directory' to discover them."
                    ),
                    details={"field": "scenarios"},
                )
            resolved_paths.append(resolved)
        if not any(path.is_file() for path in resolved_paths):
            return error(
                "NOT_FOUND",
                f"Scenario file not found: {scenario_files[0][:200]}",
                suggestion="Check that the scenario file exists inside the project root.",
            )
        files = [str(path) for path in resolved_paths]
    else:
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
        files = [
            str(resolved)
            for path in find_scenario_files(str(scenario_dir))
            if (resolved := resolve_inside(path, base)) is not None
        ]

    if not files:
        return error(
            "NOT_FOUND",
            f"No scenario files found in {directory}",
            suggestion="Check that the directory contains .scenario.yaml files.",
        )

    # Parse scenarios; keep unparseable files so they are reported as error scenarios.
    entries: list[tuple[Scenario | None, str, str | None]] = []
    for filepath in files:
        result = parse_scenario_file(filepath)
        if result.success:
            scenario = result.scenario
            # Apply filters
            if job_filter and job_filter.lower() not in scenario.job.lower():
                continue
            if tags_filter and not all(t in scenario.tags for t in tags_filter):
                continue
            entries.append((scenario, filepath, None))
        else:
            entries.append((None, filepath, result.error))

    if not entries:
        return error(
            "NOT_FOUND",
            "No scenarios matched the given filters",
            suggestion="Adjust your filters or add more scenarios.",
        )

    # Execute scenarios
    start_time = time.monotonic()
    results: list[ScenarioResult] = []

    config = InProcessExecutorConfig(
        handler=handler,
        stop_on_failure=fail_fast,
    )
    executor = InProcessExecutor(config)

    async def run_one(
        scenario: Scenario | None, filepath: str, parse_error: str | None
    ) -> ScenarioResult:
        if scenario is None:
            now = datetime.now(UTC)
            return ScenarioResult(
                scenario_path=filepath,
                job_name="",
                outcome="error",
                duration_ms=0,
                step_results=[],
                passed_steps=0,
                failed_steps=0,
                skipped_steps=0,
                started_at=now,
                completed_at=now,
                error=ScenarioError(
                    type="parse_error",
                    message=parse_error or "Scenario could not be parsed",
                ),
            )
        try:
            if timeout is None:
                result = await executor.execute(scenario)
            else:
                result = await asyncio.wait_for(executor.execute(scenario), timeout / 1000)
        except Exception as exc:
            if not isinstance(exc, asyncio.TimeoutError):
                logger.warning("Scenario %s raised", filepath, exc_info=True)
            return ScenarioResult(
                scenario_path=filepath,
                job_name=scenario.job,
                outcome="error",
                duration_ms=0,
                step_results=[],
                passed_steps=0,
                failed_steps=0,
                skipped_steps=len(scenario.steps),
                started_at=datetime.now(UTC),
                completed_at=datetime.now(UTC),
            )
        result.scenario_path = filepath
        return result

    # Run in batches of `concurrency`; fail_fast stops after the failing batch.
    for i in range(0, len(entries), concurrency):
        batch = entries[i : i + concurrency]
        batch_results = await asyncio.gather(*(run_one(s, p, e) for s, p, e in batch))
        results.extend(batch_results)
        if fail_fast and any(r.outcome in ("fail", "partial", "error") for r in batch_results):
            break

    total_duration = int((time.monotonic() - start_time) * 1000)
    summary = calculate_summary(results)

    report = TestReport(
        title=title,
        duration_ms=total_duration,
        scenarios=results,
        summary=summary,
        generated_at=datetime.now(UTC),
    )

    # Format output
    formatted_output = ""
    if output_format == "terminal":
        formatted_output = _format_terminal(report)
    elif output_format == "markdown":
        formatted_output = _format_markdown(report)

    exit_code = 0 if summary.failed_scenarios == 0 and summary.error_scenarios == 0 else 1

    reasoning = (
        f"Executed {summary.total_scenarios} scenario(s): "
        f"{summary.passed_scenarios} passed, {summary.failed_scenarios} failed"
    )
    if summary.error_scenarios:
        reasoning += f", {summary.error_scenarios} error(s)"
    reasoning += "."

    return success(
        {
            "report": {
                "title": report.title,
                "duration_ms": report.duration_ms,
                "summary": {
                    "total_scenarios": summary.total_scenarios,
                    "passed_scenarios": summary.passed_scenarios,
                    "failed_scenarios": summary.failed_scenarios,
                    "error_scenarios": summary.error_scenarios,
                    "total_steps": summary.total_steps,
                    "passed_steps": summary.passed_steps,
                    "failed_steps": summary.failed_steps,
                    "skipped_steps": summary.skipped_steps,
                    "pass_rate": summary.pass_rate,
                },
                "scenarios": [
                    {
                        "scenario_path": r.scenario_path,
                        "job_name": r.job_name,
                        "outcome": r.outcome,
                        "duration_ms": r.duration_ms,
                        "passed_steps": r.passed_steps,
                        "failed_steps": r.failed_steps,
                        "skipped_steps": r.skipped_steps,
                        **(
                            {"error": {"type": r.error.type, "message": r.error.message}}
                            if r.error is not None
                            else {}
                        ),
                    }
                    for r in results
                ],
            },
            "exit_code": exit_code,
            "formatted_output": formatted_output,
        },
        reasoning=reasoning,
        confidence=0.95,
    )


def _format_terminal(report: TestReport) -> str:
    """Format report for terminal output."""
    lines: list[str] = []
    s = report.summary
    lines.append(f"\n{report.title}")
    lines.append("=" * len(report.title))
    for r in report.scenarios:
        icon = {"pass": "✓", "fail": "✗", "error": "⚠", "partial": "◐"}.get(r.outcome, "○")
        label = r.job_name or r.scenario_path
        lines.append(f"  {icon} {label} ({r.duration_ms}ms)")
        if r.error is not None:
            lines.append(f"    └─ {r.error.type}: {r.error.message}")
    lines.append("")
    lines.append(
        f"Results: {s.passed_scenarios}/{s.total_scenarios} passed "
        f"({s.pass_rate:.0%}) in {report.duration_ms}ms"
    )
    return "\n".join(lines)


def _format_markdown(report: TestReport) -> str:
    """Format report as markdown."""
    lines: list[str] = []
    s = report.summary
    lines.append(f"# {report.title}")
    lines.append("")
    lines.append("## Summary")
    lines.append(
        f"- **Scenarios**: {s.passed_scenarios}/{s.total_scenarios} passed ({s.pass_rate:.0%})"
    )
    lines.append(f"- **Steps**: {s.passed_steps}/{s.total_steps}")
    lines.append(f"- **Duration**: {report.duration_ms}ms")
    lines.append("")
    lines.append("## Scenarios")
    lines.append("| Job | Outcome | Duration |")
    lines.append("|-----|---------|----------|")
    for r in report.scenarios:
        label = r.job_name or r.scenario_path
        lines.append(f"| {label} | {r.outcome} | {r.duration_ms}ms |")
    error_rows = [r for r in report.scenarios if r.error is not None]
    if error_rows:
        lines.append("")
        lines.append("## Errors")
        for r in error_rows:
            assert r.error is not None
            label = r.job_name or r.scenario_path
            lines.append(f"- **{label}**: `{r.error.type}` — {r.error.message}")
    return "\n".join(lines)
