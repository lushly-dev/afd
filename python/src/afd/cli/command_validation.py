"""Per-command validation for ``afd validate`` (parity with TypeScript ``mode: "commands"``).

Validates each listed tool's name, description, ``inputSchema``, ``_meta.examples``
and approval policy. With ``--execute``, calls only tools positively marked
read-only (``_meta.mutation: false`` or ``annotations.readOnlyHint: true``, with
no contradicting mutation, destructive, or non-read-only markers) and validates
their ``CommandResult``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from rich.text import Text

from afd.cli.connection_results import echo_success, echo_validation_failed
from afd.cli.output import console, plain, print_info, print_success, print_warning
from afd.cli.surface_commands import approval_policy_warnings
from afd.testing.validators import (
    ResultValidationOptions,
    ValidationError,
    ValidationResult,
    ValidationWarning,
    validate_result,
)
from afd.transports.base import ToolInfo


def tool_category(tool: ToolInfo) -> str:
    """The category a tool is listed under: ``_meta.category``, else the kebab-case
    domain before the first ``-`` (``todo-create`` -> ``todo``), else its whole name."""
    meta = tool.meta if isinstance(tool.meta, Mapping) else None
    advertised = meta.get("category") if meta is not None else None
    if isinstance(advertised, str) and advertised != "":
        return advertised
    name = tool.name if isinstance(tool.name, str) else ""
    prefix = name.split("-", 1)[0]
    return prefix or name


def matches_category(tool: ToolInfo, category: str) -> bool:
    """Whether ``tool`` belongs to ``category``, as :func:`tool_category` defines it."""
    return tool_category(tool) == category


def get_execution_skip_reason(tool: ToolInfo) -> str | None:
    """Why ``--execute`` must not call ``tool``, or ``None`` when calling it is safe.

    Under MCP, a tool without annotations may mutate state, so only tools positively
    marked read-only (``annotations.readOnlyHint is True`` or ``_meta.mutation is False``)
    are executed. Explicit mutation, destructive, or non-read-only markers always win.
    """
    meta = tool.meta if isinstance(tool.meta, Mapping) else None
    annotations = tool.annotations if isinstance(tool.annotations, Mapping) else None

    if meta is not None and meta.get("mutation") is True:
        return "mutation: true"
    if meta is not None and meta.get("destructive") is True:
        return "destructive: true"
    if annotations is not None and annotations.get("destructiveHint") is True:
        return "destructiveHint: true"
    if annotations is not None and annotations.get("readOnlyHint") is False:
        return "readOnlyHint: false"
    if (meta is not None and meta.get("mutation") is False) or (
        annotations is not None and annotations.get("readOnlyHint") is True
    ):
        return None
    return "not marked read-only"


def get_execution_input(tool: ToolInfo) -> dict[str, Any]:
    """Input for an executed tool: its first advertised example input, otherwise ``{}``."""
    meta = tool.meta if isinstance(tool.meta, Mapping) else None
    examples = meta.get("examples") if meta is not None else None
    if isinstance(examples, list) and examples:
        first = examples[0]
        if isinstance(first, Mapping):
            candidate = first.get("input")
            if isinstance(candidate, Mapping):
                return dict(candidate)
    return {}


def validate_tool_listing(tool: ToolInfo) -> ValidationResult:
    """Validate one ``tools/list`` entry without calling it."""
    errors: list[ValidationError] = []
    warnings: list[ValidationWarning] = []

    if not isinstance(tool.name, str) or not tool.name.strip():
        errors.append(
            ValidationError(path="name", message="Tool must have a name", code="MISSING_NAME")
        )

    description = tool.description.strip() if isinstance(tool.description, str) else ""
    if not description:
        errors.append(
            ValidationError(
                path="description",
                message="Tool must have a description",
                code="MISSING_DESCRIPTION",
            )
        )
    elif len(description) < 10:
        warnings.append(
            ValidationWarning(
                path="description",
                message="Description should be more detailed",
                code="SHORT_DESCRIPTION",
            )
        )

    if not isinstance(tool.input_schema, Mapping) or tool.input_schema.get("type") != "object":
        errors.append(
            ValidationError(
                path="inputSchema",
                message='inputSchema must be a JSON Schema with type "object"',
                code="INVALID_INPUT_SCHEMA",
            )
        )

    meta = tool.meta if isinstance(tool.meta, Mapping) else None
    if meta is not None and "examples" in meta:
        examples = meta["examples"]
        if not isinstance(examples, list):
            errors.append(
                ValidationError(
                    path="_meta.examples",
                    message="_meta.examples must be an array",
                    code="INVALID_EXAMPLES",
                )
            )
        else:
            for index, example in enumerate(examples):
                if not isinstance(example, Mapping) or not isinstance(
                    example.get("input"), Mapping
                ):
                    errors.append(
                        ValidationError(
                            path=f"_meta.examples[{index}].input",
                            message="Example input must be an object",
                            code="INVALID_EXAMPLE_INPUT",
                        )
                    )

    if meta is not None:
        for warning in approval_policy_warnings(tool):
            warnings.append(
                ValidationWarning(
                    path=warning["path"],
                    message=warning["message"],
                    code=warning["code"],
                )
            )

    return ValidationResult(valid=len(errors) == 0, errors=errors, warnings=warnings)


def validate_tool_result(raw: Any) -> ValidationResult:
    """Validate a tool call result as a ``CommandResult`` (example inputs may omit ``data``).

    Non-AFD tool results (values without a boolean ``success`` field) are wrapped in
    ``{"success": True, "data": raw}``, matching ``McpClient.call()`` in TypeScript and Python.
    """
    explicit_null_confidence = False
    if isinstance(raw, Mapping) and isinstance(raw.get("success"), bool):
        target: Any = dict(raw)
        explicit_null_confidence = "confidence" in raw and raw["confidence"] is None
    elif not isinstance(raw, Mapping) and isinstance(getattr(raw, "success", None), bool):
        target = raw
    else:
        target = {"success": True, "data": raw}
    result = validate_result(target, ResultValidationOptions(require_data=False))
    if explicit_null_confidence:
        errors = [
            *result.errors,
            ValidationError(
                path="confidence",
                message="confidence must be a number",
                code="INVALID_CONFIDENCE_TYPE",
            ),
        ]
        return ValidationResult(valid=False, errors=errors, warnings=result.warnings)
    return result


@dataclass
class ToolValidation:
    """Validation outcome for a single listed tool."""

    name: str
    validation: ValidationResult
    skipped: str | None = None
    error: str | None = None


@dataclass
class CommandValidationSummary:
    """Aggregated per-command validation counts and overall validity."""

    pass_count: int
    warn_count: int
    fail_count: int
    skip_count: int
    valid: bool


def summarize_per_command(
    results: Sequence[ToolValidation],
    strict: bool,
) -> CommandValidationSummary:
    """Summarize per-command outcomes with the same rules as TypeScript's ``validate.ts``."""
    pass_count = 0
    warn_count = 0
    fail_count = 0
    skip_count = sum(1 for result in results if result.skipped is not None)

    for result in results:
        if result.error is not None or not result.validation.valid:
            fail_count += 1
        elif result.validation.warnings:
            if strict:
                fail_count += 1
            else:
                warn_count += 1
        elif result.skipped is None:
            pass_count += 1

    return CommandValidationSummary(
        pass_count=pass_count,
        warn_count=warn_count,
        fail_count=fail_count,
        skip_count=skip_count,
        valid=fail_count == 0 and not (strict and warn_count > 0),
    )


def build_command_validation_report(
    results: Sequence[ToolValidation],
    *,
    execute: bool,
    strict: bool,
    category: str | None = None,
) -> tuple[dict[str, Any], CommandValidationSummary]:
    """Build the ``mode: "commands"`` JSON report and its summary counts."""
    summary = summarize_per_command(results, strict)
    report: dict[str, Any] = {
        "mode": "commands",
        "valid": summary.valid,
        "executed": execute,
        "strict": strict,
    }
    if category is not None:
        report["category"] = category
    report["summary"] = {
        "total": len(results),
        "passed": summary.pass_count,
        "warnings": summary.warn_count,
        "failed": summary.fail_count,
        "skipped": summary.skip_count,
    }
    entries: list[dict[str, Any]] = []
    for result in results:
        entry: dict[str, Any] = {
            "name": result.name,
            "valid": (
                result.error is None
                and result.validation.valid
                and not (strict and bool(result.validation.warnings))
            ),
            "errors": [
                {"path": err.path, "message": err.message, "code": err.code}
                for err in result.validation.errors
            ],
            "warnings": [
                {"path": warn.path, "message": warn.message, "code": warn.code}
                for warn in result.validation.warnings
            ],
        }
        if result.skipped is not None:
            entry["skipped"] = result.skipped
        if result.error is not None:
            entry["error"] = result.error
        entries.append(entry)
    report["results"] = entries
    return report, summary


def report_command_validation(
    results: Sequence[ToolValidation],
    *,
    execute: bool,
    strict: bool,
    category: str | None,
    json_output: bool,
    verbose: bool,
) -> bool:
    """Print per-command validation results as JSON or sanitized terminal text.

    Returns ``True`` when validation passed, ``False`` when it failed.
    """
    report, summary = build_command_validation_report(
        results, execute=execute, strict=strict, category=category
    )

    if json_output:
        if summary.valid:
            echo_success(report)
        else:
            warn_suffix = f", {summary.warn_count} warnings" if summary.warn_count > 0 else ""
            echo_validation_failed(
                f"Validation failed: {summary.fail_count} failed{warn_suffix}",
                "Inspect error.details.results for the failing tools and fix the reported issues",
                report,
            )
        return summary.valid

    console.print()
    console.print(Text("Validation Results:", style="bold"))
    console.print()

    for result in results:
        label = plain(result.name)
        if result.skipped is not None:
            label = Text.assemble(label, " ", plain(f"skipped ({result.skipped})", "dim"))
        if result.error is not None:
            console.print(Text.assemble(Text("✗ ", style="red"), label))
            if verbose:
                console.print(plain(f"  Error: {result.error}", "dim"))
        elif not result.validation.valid:
            console.print(Text.assemble(Text("✗ ", style="red"), label))
            if verbose:
                for err in result.validation.errors:
                    console.print(plain(f"  - {err.path}: {err.message}", "red"))
        elif result.validation.warnings:
            if strict:
                console.print(Text.assemble(Text("✗ ", style="red"), label))
            else:
                console.print(Text.assemble(Text("△ ", style="yellow"), label))
            if verbose:
                for warn in result.validation.warnings:
                    console.print(plain(f"  - {warn.path}: {warn.message}", "yellow"))
        elif result.skipped is not None:
            console.print(Text.assemble(Text("○ ", style="dim"), label))
        else:
            console.print(Text.assemble(Text("✓ ", style="green"), label))

    console.print()
    console.print(Text("Summary:", style="bold"))
    console.print(Text.assemble("  ", Text(str(summary.pass_count), style="green"), " passed"))
    if summary.warn_count > 0:
        console.print(
            Text.assemble("  ", Text(str(summary.warn_count), style="yellow"), " warnings")
        )
    if summary.fail_count > 0:
        console.print(Text.assemble("  ", Text(str(summary.fail_count), style="red"), " failed"))
    if summary.skip_count > 0:
        console.print(
            Text.assemble(
                "  ",
                Text(str(summary.skip_count), style="dim"),
                " not executed (mutation, destructive, or not marked read-only)",
            )
        )
    console.print()
    print_info(
        "Called read-only tools with _meta.examples[0].input, or {} when none is advertised."
        if execute
        else "Checked the tool listing only; no tools were executed. Use --execute to call them."
    )

    if not summary.valid:
        console.print()
        print_warning("Validation failed. Fix the issues above.")
    elif summary.warn_count > 0:
        console.print()
        print_info("Validation passed with warnings. Consider addressing them.")
    else:
        console.print()
        print_success("All commands validated successfully!")

    return summary.valid
