"""Report the result of ``afd validate --surface``: as JSON, or as text for a terminal."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from afd.cli.connection_results import echo_success, echo_validation_failed
from afd.cli.output import console, plain, print_error, print_info, print_success, print_warning
from afd.cli.terminal import safe_json

if TYPE_CHECKING:
    from afd.cli.surface_skills import SkillCatalogCheck
    from afd.testing.surface.types import SurfaceValidationResult


def report_surface(
    result: SurfaceValidationResult,
    skill_check: SkillCatalogCheck,
    source_warnings: list[str],
    *,
    strict: bool,
    json_output: bool,
    verbose: bool,
) -> bool:
    """Print the surface findings and the skill-catalog check; return whether validation passed.

    With ``strict``, an unsuppressed skill warning fails validation as an error would.
    """
    skill_warnings = sum(1 for finding in skill_check.findings if not finding.suppressed) + (
        1 if skill_check.warning else 0
    )
    skill_suppressed = sum(1 for finding in skill_check.findings if finding.suppressed)
    all_warnings = [
        *source_warnings,
        *([skill_check.warning] if skill_check.warning else []),
    ]
    effective_valid = result.valid and not (strict and skill_warnings > 0)
    total_warning_count = result.summary.warning_count + skill_warnings
    total_suppressed_count = result.summary.suppressed_count + skill_suppressed

    if json_output:
        payload: dict[str, Any] = {
            "mode": "surface",
            "valid": effective_valid,
            "strict": strict,
            "warnings": all_warnings,
            "findings": [
                {
                    "rule": finding.rule,
                    "severity": finding.severity,
                    "message": finding.message,
                    "commands": finding.commands,
                    "suggestion": finding.suggestion,
                    "suppressed": finding.suppressed,
                    "evidence": finding.evidence,
                }
                for finding in result.findings
            ],
            "summary": {
                "commandCount": result.summary.command_count,
                "errorCount": result.summary.error_count,
                "warningCount": total_warning_count,
                "infoCount": result.summary.info_count,
                "suppressedCount": total_suppressed_count,
                "rulesEvaluated": result.summary.rules_evaluated,
                "durationMs": result.summary.duration_ms,
            },
        }
        if skill_check.skill_count is not None or skill_check.warning is not None:
            skills_payload: dict[str, Any] = {
                "findings": [
                    {
                        "rule": finding.rule,
                        "severity": finding.severity,
                        "skill": finding.skill,
                        **({"file": finding.file} if finding.file is not None else {}),
                        "source": finding.source,
                        "message": finding.message,
                        "suggestion": finding.suggestion,
                        "suppressed": finding.suppressed,
                        "evidence": finding.evidence,
                    }
                    for finding in skill_check.findings
                ],
            }
            if skill_check.skill_count is not None:
                skills_payload["skillCount"] = skill_check.skill_count
            if skill_check.warning is not None:
                skills_payload["warning"] = skill_check.warning
            payload["skills"] = skills_payload
        if effective_valid:
            echo_success(payload)
        else:
            summary = payload["summary"]
            echo_validation_failed(
                f"Surface validation failed: {summary['errorCount']} errors, "
                f"{summary['warningCount']} warnings",
                "Inspect error.details.findings and error.details.skills for the issues to fix",
                payload,
            )
        return effective_valid
    else:
        for warning in source_warnings:
            print_warning(warning)
        print_info(f"Surface validation analyzed {result.summary.command_count} commands")
        severity_buckets = {
            "error": [
                finding
                for finding in result.findings
                if not finding.suppressed and finding.severity == "error"
            ],
            "warning": [
                finding
                for finding in result.findings
                if not finding.suppressed and finding.severity == "warning"
            ],
            "info": [
                finding
                for finding in result.findings
                if not finding.suppressed and finding.severity == "info"
            ],
        }
        for severity, findings in severity_buckets.items():
            if not findings:
                continue
            if severity == "error":
                print_error(f"{len(findings)} error finding(s)")
            elif severity == "warning":
                print_warning(f"{len(findings)} warning finding(s)")
            else:
                print_info(f"{len(findings)} info finding(s)")
            for finding in findings:
                # Findings quote command names and descriptions: print them as text.
                console.print(plain(f"  [{severity}] {finding.rule}: {finding.message}"))
                if verbose:
                    console.print(plain(f"    Commands: {', '.join(finding.commands)}"))
                    console.print(plain(f"    Fix: {finding.suggestion}"))
                    if finding.evidence:
                        evidence = safe_json(finding.evidence, sort_keys=True)
                        console.print(plain(f"    Evidence: {evidence}"))

        if skill_check.warning:
            print_warning(skill_check.warning)
        if skill_check.skill_count is not None:
            print_info(
                f"Skill catalog: {skill_check.skill_count} skill(s) checked against "
                "Claude Code's limits"
            )
            shown_skills = [finding for finding in skill_check.findings if not finding.suppressed]
            if shown_skills:
                print_warning(f"{len(shown_skills)} skill warning finding(s)")
                for skill_finding in shown_skills:
                    console.print(
                        plain(f"  [warning] {skill_finding.rule}: {skill_finding.message}")
                    )
                    if verbose:
                        console.print(plain(f"    Fix: {skill_finding.suggestion}"))
                        if skill_finding.evidence:
                            evidence = safe_json(skill_finding.evidence, sort_keys=True)
                            console.print(plain(f"    Evidence: {evidence}"))

        if total_suppressed_count:
            print_info(f"{total_suppressed_count} finding(s) suppressed")

        if effective_valid and total_warning_count == 0:
            print_success("Surface validation passed!")
        elif effective_valid:
            print_warning("Surface validation passed with warnings")
        else:
            print_error("Surface validation failed")
        return effective_valid
