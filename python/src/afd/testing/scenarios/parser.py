"""
YAML Scenario Parser.

Parses .scenario.yaml files into typed Scenario objects.
Uses PyYAML for parsing with strict validation.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Literal

import yaml

from afd.core.actor import ACTOR_KINDS, Actor, is_actor_kind
from afd.testing.scenarios.types import (
    _EXPLICIT_NULL,
    Expectation,
    FixtureConfig,
    FollowExpectation,
    Scenario,
    Step,
    StepScope,
    Verification,
    find_expectation_problems,
    is_step_reference_string,
)

# ============================================================================
# Parser Result Types
# ============================================================================


@dataclass
class ParseSuccess:
    success: Literal[True]
    scenario: Scenario


@dataclass
class ParseError:
    success: Literal[False]
    error: str
    path: str | None = None
    line: int | None = None


ParseResult = ParseSuccess | ParseError


# ============================================================================
# YAML Schema Validation
# ============================================================================

_FOLLOW_KEYS = ("input", "expect", "retry")
"""The keys a step's ``follow`` object may hold."""

_ACTOR_KEYS = ("kind", "id", "label", "onBehalfOf")
"""The keys a step's ``actor`` object may hold."""


def _validate_scenario_yaml(raw: Any, file_path: str) -> ParseResult:
    """Validate and transform raw YAML into a Scenario object."""
    if not isinstance(raw, dict):
        return ParseError(
            success=False, error="Scenario file must contain a YAML object", path=file_path
        )

    # Validate required 'name' field
    name = raw.get("name")
    if not isinstance(name, str) or not name.strip():
        return ParseError(
            success=False,
            error="Scenario must have a non-empty 'name' field",
            path=file_path,
        )

    # Validate required 'description' field
    description = raw.get("description")
    if not isinstance(description, str) or not description.strip():
        return ParseError(
            success=False,
            error="Scenario must have a non-empty 'description' field",
            path=file_path,
        )

    # Validate required 'job' field
    job = raw.get("job")
    if not isinstance(job, str) or not job.strip():
        return ParseError(
            success=False,
            error="Scenario must have a non-empty 'job' field (kebab-case identifier)",
            path=file_path,
        )

    # Validate 'steps' array
    raw_steps = raw.get("steps")
    if not isinstance(raw_steps, list) or len(raw_steps) == 0:
        return ParseError(
            success=False,
            error="Scenario must have at least one step",
            path=file_path,
        )

    # Parse tags (optional, defaults to empty list)
    raw_tags = raw.get("tags")
    tags = [t for t in raw_tags if isinstance(t, str)] if isinstance(raw_tags, list) else []

    # Parse steps
    steps_result = _parse_steps(raw_steps, file_path)
    if isinstance(steps_result, ParseError):
        return steps_result
    steps = steps_result

    # Parse optional fixture
    fixture_result = _parse_fixture(raw.get("fixture"))
    if isinstance(fixture_result, ParseError):
        return ParseError(success=False, error=fixture_result.error, path=file_path)
    fixture = fixture_result

    # Parse optional verification
    verify_result = _parse_verification(raw.get("verify"))
    if isinstance(verify_result, ParseError):
        return ParseError(success=False, error=verify_result.error, path=file_path)
    verification = verify_result

    # Build isolation
    isolation = raw.get("isolation")
    if isolation not in ("fresh", "chained"):
        isolation = None

    # Build depends_on
    raw_depends = raw.get("dependsOn") or raw.get("depends_on")
    depends_on = (
        [d for d in raw_depends if isinstance(d, str)] if isinstance(raw_depends, list) else None
    )

    # Build timeout
    timeout = raw.get("timeout")
    timeout = None if not isinstance(timeout, (int, float)) else int(timeout)

    # Build version
    version = raw.get("version")
    if not isinstance(version, str):
        version = None

    scenario = Scenario(
        name=name,
        description=description,
        job=job,
        steps=steps,
        tags=tags,
        version=version,
        fixture=fixture,
        isolation=isolation,
        depends_on=depends_on,
        timeout=timeout,
        verify=verification,
    )

    return ParseSuccess(success=True, scenario=scenario)


def _parse_steps(raw: list[Any], file_path: str) -> list[Step] | ParseError:
    """Parse steps array from YAML."""
    steps: list[Step] = []

    for i, item in enumerate(raw):
        step_num = i + 1

        if not isinstance(item, dict):
            return ParseError(
                success=False,
                error=f"Step {step_num} must be an object",
                path=file_path,
            )

        # Command (required)
        command = item.get("command")
        if not isinstance(command, str) or not command.strip():
            return ParseError(
                success=False,
                error=f"Step {step_num} must have a non-empty 'command' field",
                path=file_path,
            )

        # Parse expect (required)
        expect_result = _parse_expectation(item.get("expect"), step_num, file_path)
        if expect_result is None:
            return ParseError(
                success=False,
                error=f"Step {step_num} must have an 'expect' block",
                path=file_path,
            )
        if isinstance(expect_result, ParseError):
            return expect_result

        # Parse input (optional)
        raw_input = item.get("input")
        step_input = raw_input if isinstance(raw_input, dict) else None

        # Description
        desc = item.get("description")
        description = desc if isinstance(desc, str) else None

        # continueOnFailure / continue_on_failure
        continue_on_failure = bool(item.get("continueOnFailure") or item.get("continue_on_failure"))

        # follow (optional): only on a step that expects a refusal
        follow = _parse_follow(item.get("follow"), step_num, file_path)
        if isinstance(follow, ParseError):
            return follow
        if follow is not None and expect_result.success:
            return ParseError(
                success=False,
                error=f"Step {step_num} 'follow' needs a refusal to follow: "
                "set 'expect.success' to false",
                path=file_path,
            )

        # actor (optional): shorthand ActorKind string or { kind, id?, label?, onBehalfOf? }
        actor = _parse_step_actor(item["actor"], step_num, file_path) if "actor" in item else None
        if isinstance(actor, ParseError):
            return actor

        # scope (optional): non-empty string or plain JSON object
        scope = _parse_step_scope(item["scope"], step_num, file_path) if "scope" in item else None
        if isinstance(scope, ParseError):
            return scope

        # meta (optional): plain JSON object keyed by _meta key; `meta: null` or bare `meta:`
        # is refused rather than silently dropped.
        step_meta: dict[str, Any] | None = None
        if "meta" in item:
            raw_meta = item["meta"]
            if not isinstance(raw_meta, dict):
                return ParseError(
                    success=False,
                    error=f"Step {step_num} 'meta' must be an object",
                    path=file_path,
                )
            step_meta = raw_meta

        steps.append(
            Step(
                command=command,
                expect=expect_result,
                input=step_input,
                description=description,
                continue_on_failure=continue_on_failure,
                follow=follow,
                actor=actor,
                scope=scope,
                meta=step_meta,
            )
        )

    return steps


def _parse_step_actor(raw: Any, step_num: int, file_path: str) -> Actor | ParseError:
    """Parse a step's ``actor``: shorthand ``ActorKind`` string or actor object."""
    allowed_kinds = ", ".join(f"'{k}'" for k in ACTOR_KINDS)
    if isinstance(raw, str):
        if not is_actor_kind(raw):
            return ParseError(
                success=False,
                error=f"Step {step_num} 'actor' must be a valid ActorKind ({allowed_kinds}) "
                "or an actor object",
                path=file_path,
            )
        return Actor(kind=raw)  # type: ignore[arg-type]
    if not isinstance(raw, dict):
        return ParseError(
            success=False,
            error=f"Step {step_num} 'actor' must be an ActorKind string or an actor object",
            path=file_path,
        )
    unknown = [key for key in raw if key not in _ACTOR_KEYS]
    if unknown:
        listed = ", ".join(f"'{key}'" for key in unknown)
        return ParseError(
            success=False,
            error=f"Unknown {'field' if len(unknown) == 1 else 'fields'} {listed} in step "
            f"{step_num} 'actor' (allowed: {', '.join(_ACTOR_KEYS)})",
            path=file_path,
        )
    kind = raw.get("kind")
    if not is_actor_kind(kind):
        return ParseError(
            success=False,
            error=f"Step {step_num} 'actor.kind' must be one of {allowed_kinds}",
            path=file_path,
        )
    for field_name in ("id", "label", "onBehalfOf"):
        if field_name in raw and not isinstance(raw[field_name], str):
            return ParseError(
                success=False,
                error=f"Step {step_num} 'actor.{field_name}' must be a string",
                path=file_path,
            )
    return Actor(
        kind=kind,  # type: ignore[arg-type]
        id=raw.get("id"),
        label=raw.get("label"),
        on_behalf_of=raw.get("onBehalfOf"),
    )


def _parse_step_scope(raw: Any, step_num: int, file_path: str) -> StepScope | ParseError:
    """Parse a step's ``scope``: non-empty string or plain JSON object."""
    if isinstance(raw, str):
        if not raw.strip():
            return ParseError(
                success=False,
                error=f"Step {step_num} 'scope' must be a non-empty string or an object",
                path=file_path,
            )
        return raw
    if isinstance(raw, dict):
        return raw
    return ParseError(
        success=False,
        error=f"Step {step_num} 'scope' must be a non-empty string or an object",
        path=file_path,
    )


def _parse_follow(raw: Any, step_num: int, file_path: str) -> FollowExpectation | ParseError | None:
    """Parse a step's ``follow``: ``true`` (follow with the defaults) or ``{input, expect, retry}``."""
    if raw is None or raw is False:
        return None
    if raw is True:
        return FollowExpectation()
    if not isinstance(raw, dict):
        return ParseError(
            success=False,
            error=f"Step {step_num} 'follow' must be true or an object with input, expect and retry",
            path=file_path,
        )
    unknown = [key for key in raw if key not in _FOLLOW_KEYS]
    if unknown:
        listed = ", ".join(f"'{key}'" for key in unknown)
        return ParseError(
            success=False,
            error=f"Unknown {'field' if len(unknown) == 1 else 'fields'} {listed} in step "
            f"{step_num} 'follow' (allowed: {', '.join(_FOLLOW_KEYS)})",
            path=file_path,
        )

    follow_input = raw.get("input")
    if follow_input is not None and not isinstance(follow_input, dict):
        return ParseError(
            success=False,
            error=f"Step {step_num} 'follow.input' must be an object",
            path=file_path,
        )

    parsed: dict[str, Expectation | None] = {}
    for key in ("expect", "retry"):
        value = raw.get(key)
        if value is None:
            parsed[key] = None
            continue
        expectation = _parse_expectation(value, step_num, file_path, f"follow.{key}")
        if isinstance(expectation, ParseError):
            return expectation
        parsed[key] = expectation

    return FollowExpectation(input=follow_input, expect=parsed["expect"], retry=parsed["retry"])


def _parse_expectation(
    raw: Any, step_num: int, file_path: str, field: str = "expect"
) -> Expectation | ParseError | None:
    """Parse a step's expectation, or the ``follow.expect`` or ``follow.retry`` named by
    ``field``."""
    if raw is None:
        return None

    if not isinstance(raw, dict):
        return ParseError(
            success=False,
            error=f"Step {step_num} '{field}' must be an object",
            path=file_path,
        )

    # Check for 'success' field (required)
    if "success" not in raw or not isinstance(raw["success"], bool):
        return ParseError(
            success=False,
            error=f"Step {step_num} '{field}' must have a boolean 'success' field",
            path=file_path,
        )

    # Parse error block
    error: dict[str, Any] | None = None
    raw_error = raw.get("error")
    if isinstance(raw_error, dict):
        error = {
            "code": raw_error.get("code") if isinstance(raw_error.get("code"), str) else None,
            "message": raw_error.get("message")
            if isinstance(raw_error.get("message"), str)
            else None,
        }
        # A string the suggestion must contain, or a matcher, as the TypeScript runner reads it;
        # find_expectation_problems below judges it.
        suggestion = raw_error.get("suggestion")
        if suggestion is not None:
            error["suggestion"] = suggestion
        # The recovery fields to check; find_expectation_problems below judges them.
        recovery = raw_error.get("recovery")
        if recovery is not None:
            error["recovery"] = recovery
        # Assertions on error.details (fields or matcher); explicit `details: null` / bare
        # `details:` is preserved via _EXPLICIT_NULL so find_expectation_problems refuses it.
        if "details" in raw_error:
            details = raw_error["details"]
            error["details"] = _EXPLICIT_NULL if details is None else details

    # Parse data assertions
    raw_data = raw.get("data")
    if (
        raw_data is not None
        and not isinstance(raw_data, dict)
        and not is_step_reference_string(raw_data)
    ):
        return ParseError(
            success=False,
            error=f"Step {step_num} '{field}.data' must be an object",
            path=file_path,
        )
    data = raw_data

    # Parse metadata assertions: present means an object (or exact step reference), so
    # `metadata: null` (or bare `metadata:`) is refused rather than dropped.
    if "metadata" in raw and raw["metadata"] is None:
        return ParseError(
            success=False,
            error=f"Step {step_num}{'' if field == 'expect' else f' {field!r}'}: 'metadata' must be an object",
            path=file_path,
        )
    metadata = raw.get("metadata")

    # Reasoning
    reasoning = raw.get("reasoning")
    if not isinstance(reasoning, str):
        reasoning = None

    # Confidence: finite number in [0, 1] or exact step reference; invalid values are passed
    # through so find_expectation_problems reports them consistently with TypeScript.
    confidence: Any = None
    if "confidence" in raw:
        raw_confidence = raw["confidence"]
        if raw_confidence is None:
            confidence = _EXPLICIT_NULL
        elif is_step_reference_string(raw_confidence):
            confidence = raw_confidence
        elif isinstance(raw_confidence, (int, float)) and not isinstance(raw_confidence, bool):
            confidence = float(raw_confidence)
        else:
            confidence = raw_confidence

    # Collection result fields (`alternatives`, `warnings`, `sources`): explicit `null` / bare
    # keys are preserved via _EXPLICIT_NULL so find_expectation_problems refuses them.
    alternatives: Any = (
        _EXPLICIT_NULL
        if "alternatives" in raw and raw["alternatives"] is None
        else raw.get("alternatives")
    )
    warnings: Any = (
        _EXPLICIT_NULL if "warnings" in raw and raw["warnings"] is None else raw.get("warnings")
    )
    sources: Any = (
        _EXPLICIT_NULL if "sources" in raw and raw["sources"] is None else raw.get("sources")
    )

    expectation = Expectation(
        success=raw["success"],
        data=data,
        metadata=metadata,
        error=error,
        reasoning=reasoning,
        confidence=confidence,
        alternatives=alternatives,
        warnings=warnings,
        sources=sources,
    )
    # Every problem is reported, in the TypeScript runner's order: data, metadata, error,
    # recovery, details, suggestion, reasoning, confidence, alternatives, warnings, sources.
    problems = find_expectation_problems(expectation, allow_step_references=True)
    if problems:
        return ParseError(
            success=False,
            error=f"Step {step_num}{'' if field == 'expect' else f' {field!r}'}: "
            + "; ".join(problems),
            path=file_path,
        )

    return expectation


def _parse_fixture(raw: Any) -> FixtureConfig | ParseError | None:
    """Parse fixture configuration."""
    if raw is None:
        return None

    if not isinstance(raw, dict):
        return ParseError(success=False, error="Fixture must be an object")

    file_val = raw.get("file")
    if not isinstance(file_val, str) or not file_val.strip():
        return ParseError(
            success=False,
            error="Fixture must have a 'file' field (path to fixture JSON)",
        )

    base = raw.get("base")
    overrides = raw.get("overrides")

    return FixtureConfig(
        file=file_val,
        base=base if isinstance(base, str) else None,
        overrides=overrides if isinstance(overrides, dict) else None,
    )


def _parse_verification(raw: Any) -> Verification | ParseError | None:
    """Parse verification configuration."""
    if raw is None:
        return None

    if not isinstance(raw, dict):
        return ParseError(success=False, error="Verification must be an object")

    snapshot = raw.get("snapshot")
    assertions = raw.get("assertions")
    custom = raw.get("custom")

    return Verification(
        snapshot=snapshot if isinstance(snapshot, str) else None,
        assertions=[a for a in assertions if isinstance(a, str)]
        if isinstance(assertions, list)
        else None,
        custom=custom if isinstance(custom, str) else None,
    )


# ============================================================================
# Public API
# ============================================================================


def _describe_yaml_error(exc: Exception) -> tuple[str, int | None]:
    """Describe a YAML parse or constructor error without echoing file contents."""
    if isinstance(exc, yaml.MarkedYAMLError):
        problem = (exc.problem or "invalid YAML").splitlines()[0][:200]
        line = exc.problem_mark.line + 1 if exc.problem_mark is not None else None
        if line is not None:
            return f"YAML parse error at line {line}: {problem}", line
        return f"YAML parse error: {problem}", None
    raw_msg = str(exc)
    first_line = (raw_msg.splitlines()[0] if raw_msg else type(exc).__name__)[:200]
    return f"YAML parse error: {first_line}", None


def parse_scenario(yaml_str: str, file_path: str = "<string>") -> ParseResult:
    """Parse a scenario from a YAML string."""
    try:
        raw = yaml.safe_load(yaml_str)
    except (
        yaml.YAMLError,
        ValueError,
        OverflowError,
        LookupError,
        AttributeError,
        RecursionError,
    ) as e:
        message, line = _describe_yaml_error(e)
        return ParseError(
            success=False,
            error=message,
            path=file_path,
            line=line,
        )
    return _validate_scenario_yaml(raw, file_path)


def parse_scenario_file(path: str) -> ParseResult:
    """Parse a scenario from a file path."""
    try:
        with open(path, encoding="utf-8") as f:
            content = f.read()
    except (OSError, UnicodeError) as e:
        return ParseError(
            success=False,
            error=f"Failed to read file: {e}",
            path=path,
        )
    return parse_scenario(content, path)


def parse_scenario_dir(dir_path: str) -> list[ParseResult]:
    """Parse all scenario YAML files in a directory."""
    results: list[ParseResult] = []

    if not os.path.isdir(dir_path):
        return results

    for filename in sorted(os.listdir(dir_path)):
        if filename.endswith((".yaml", ".yml")):
            filepath = os.path.join(dir_path, filename)
            results.append(parse_scenario_file(filepath))

    return results
