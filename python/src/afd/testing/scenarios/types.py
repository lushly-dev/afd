"""
JTBD Scenario types for workflow testing.

A scenario represents a complete user job (JTBD) expressed as
a sequence of commands with expected outcomes.
"""

from __future__ import annotations

import math
import re
from collections.abc import Collection
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

from afd.core.actor import Actor, ActorKind
from afd.testing.scenarios.js_regex import compile_js_regex

StepActor = Actor | ActorKind
"""Step-level principal override: shorthand ``ActorKind`` or a full :class:`Actor`."""

StepScope = str | dict[str, Any]
"""Step-level scope/tenant/workspace override: non-empty string or plain JSON object."""

CollectionExpectation = dict[str, Any] | list[Any]
"""Assertion on an array-valued result field (``alternatives``, ``warnings``, ``sources``):
either an assertion matcher dict (using TypeScript matcher keys such as ``notExists``, not
Python's legacy ``not_exists`` alias) or a list of item assertions."""

# ============================================================================
# Scenario Definition
# ============================================================================


@dataclass
class FixtureConfig:
    """Configuration for scenario starting state."""

    file: str
    """Path to fixture file (JSON)."""

    base: str | None = None
    """Optional base fixture to inherit from."""

    overrides: dict[str, Any] | None = None
    """Inline overrides to apply on top of fixture."""


@dataclass
class AssertionMatcher:
    """Matchers for complex assertions.

    Example (YAML):
        expect:
          data.count: { gte: 5 }
          data.name: { contains: "xbox" }
          data.items: { length: 3 }
    """

    contains: str | None = None
    """Value contains substring."""

    matches: str | None = None
    """Value matches regex pattern."""

    exists: bool | None = None
    """Value exists (not None)."""

    not_exists: bool | None = None
    """Value does not exist."""

    length: int | None = None
    """Array/string length equals."""

    includes: Any | None = None
    """Array includes value."""

    gte: float | None = None
    """Greater than or equal."""

    lte: float | None = None
    """Less than or equal."""

    between: tuple[float, float] | None = None
    """Value is between min and max (inclusive)."""

    contains_match: Any | None = None
    """Array contains at least one element matching the sub-expectation (YAML: ``containsMatch``)."""

    contains_all: list[Any] | None = None
    """Array contains distinct elements matching every sub-expectation (YAML: ``containsAll``)."""

    not_contains_match: Any | None = None
    """Array contains no element matching the sub-expectation (YAML: ``notContainsMatch``)."""

    every: Any | None = None
    """Every element of the array matches the sub-expectation (vacuously true for ``[]``)."""

    min_length: int | None = None
    """Array or string length is at least N (YAML: ``minLength``)."""

    max_length: int | None = None
    """Array or string length is at most N (YAML: ``maxLength``)."""


@dataclass
class Expectation:
    """Expected outcome of a step."""

    success: bool
    """Whether command should succeed."""

    data: dict[str, Any] | None = None
    """Assertions on the data field (JSONPath-like keys)."""

    error: dict[str, Any] | None = None
    """Expected error details (for failure tests). Keys: ``code`` (equals), ``message``
    (contains), ``suggestion``: a string the suggestion must contain or an assertion matcher,
    ``recovery``: the structured recovery (``spec/recovery.md``), checked like ``data``, so each
    named field must match and others are ignored, e.g.
    ``{"kind": "call", "command": "issue-check"}``, and ``details``: assertions on
    ``result.error.details`` (field assertions checked like ``data`` or a matcher dict; uses
    TypeScript matcher keys, so only ``notExists`` is a matcher key and ``not_exists`` names a
    field)."""

    reasoning: str | None = None
    """Pattern match on reasoning field."""

    confidence: float | None = None
    """Minimum confidence threshold."""

    metadata: dict[str, Any] | None = None
    """Assertions on ``result.metadata``, checked like ``data`` on a success or a failure: each
    named field must match, and others are ignored (e.g. ``{"idempotentReplay": True}``)."""

    alternatives: CollectionExpectation | None = None
    """Assertions on ``result.alternatives`` (matcher dict or list of item assertions; uses
    TypeScript matcher keys, so only ``notExists`` is a matcher key)."""

    warnings: CollectionExpectation | None = None
    """Assertions on ``result.warnings`` (matcher dict or list of item assertions; uses TypeScript
    matcher keys, so only ``notExists`` is a matcher key)."""

    sources: CollectionExpectation | None = None
    """Assertions on ``result.sources`` (matcher dict or list of item assertions; uses TypeScript
    matcher keys, so only ``notExists`` is a matcher key)."""


@dataclass
class Step:
    """A single step in a scenario."""

    command: str
    """Command name to execute."""

    expect: Expectation
    """Expected results."""

    input: dict[str, Any] | None = None
    """Input parameters for the command."""

    description: str | None = None
    """Optional description explaining this step."""

    continue_on_failure: bool = False
    """Continue scenario even if this step fails."""

    follow: FollowExpectation | None = None
    """Follow the refusal's ``error.recovery`` (``spec/recovery.md``) and check that it gets
    further. Only on a step that expects a failure; see :class:`FollowExpectation`."""

    actor: StepActor | None = None
    """Optional principal override for this step only (and its ``follow`` calls)."""

    scope: StepScope | None = None
    """Optional tenant/workspace/project scope override for this step only (and its ``follow``
    calls), attached to ``context.extra["scope"]``."""

    meta: dict[str, Any] | None = None
    """Optional ``_meta`` values sent with this step's call, keyed by ``_meta`` key (for example
    ``{"dev.afd/idempotencyKey": "create-1"}``). Step references resolve here as in ``input``;
    repeated on unchanged ``retry`` / ``thenRetry`` follow-ups, omitted on recovery ``call`` and
    ``fix-input`` follow-ups, and refused when the transport cannot send ``_meta``."""


@dataclass
class FollowExpectation:
    """Following a refused step's structured recovery, and what counts as getting further.

    The runner reads the refusal's ``error.recovery`` and takes its step:

    - ``call``: runs ``recovery.command`` with ``recovery.input`` and ``input``, and judges it by
      ``expect`` (default: it succeeds). With ``thenRetry``, it then repeats the refused call
      unchanged and judges that by ``retry`` (default: it succeeds).
    - ``fix-input``: repeats the refused command with its input, ``recovery.input`` and ``input``
      merged, and judges it by ``expect`` (default: it succeeds).
    - ``retry``: repeats the refused call unchanged at once, judged by ``expect`` (default: it
      succeeds). The runner does not wait ``afterMs``; a fixture that models time arranges it.

    Whatever ``expect`` says, a followed call that fails with the same command and code as the
    refusal fails the step: following the advice led straight back to it. A refusal with no
    recovery, or one whose kind is ``external`` or ``stop``, has nothing to follow and fails the
    step; assert those with ``expect.error.recovery`` instead.

    Example (YAML)::

        - command: cell-register
          input: { branch: fix/b, issues: [302], route: sol/high }
          expect:
            success: false
            error: { code: ALREADY_CLAIMED, recovery: { kind: call, command: issue-check } }
          follow:
            expect: { success: true, data: { dispatchable: [305] } }
    """

    input: dict[str, Any] | None = None
    """Values for the recovery's ``needs``, and nothing else: a scenario cannot add to or replace
    what the recovery says. Step references resolve here as in a step's ``input``."""

    expect: Expectation | None = None
    """What the recovery's own call returns. Default: ``Expectation(success=True)``."""

    retry: Expectation | None = None
    """``call`` with ``thenRetry`` only: what the repeated refused call returns. Default: success."""


@dataclass
class Verification:
    """Final verification after all steps complete."""

    snapshot: str | None = None
    """Path to expected state snapshot (JSON)."""

    assertions: list[str] | None = None
    """Human-readable assertions."""

    custom: str | None = None
    """Path to custom verification script."""


@dataclass
class Scenario:
    """A JTBD scenario defining a complete user workflow."""

    name: str
    """Human-readable name."""

    description: str
    """What job this accomplishes (user story format)."""

    job: str
    """Job identifier (kebab-case)."""

    steps: list[Step]
    """Steps to execute."""

    tags: list[str] = field(default_factory=list)
    """Categorization tags for filtering."""

    version: str | None = None
    """Schema version."""

    fixture: FixtureConfig | None = None
    """Starting state configuration."""

    isolation: Literal["fresh", "chained"] | None = None
    """Isolation mode: fresh (default) or chained."""

    depends_on: list[str] | None = None
    """Dependencies if isolation is 'chained'."""

    timeout: int | None = None
    """Per-scenario timeout in milliseconds."""

    verify: Verification | None = None
    """Final verification after all steps."""


# ============================================================================
# Report Types
# ============================================================================

StepOutcome = Literal["pass", "fail", "skip", "error"]
ScenarioOutcome = Literal["pass", "fail", "error", "partial"]
ScenarioErrorType = Literal["parse_error", "timeout", "aborted", "unsupported", "fixture_failed"]


@dataclass
class ScenarioError:
    """Scenario-level error (unsupported transport capability, timeout, cancellation)."""

    type: ScenarioErrorType
    """Error type classification."""

    message: str
    """Human-readable error message."""


@dataclass
class StepError:
    """Detailed error information from a step."""

    type: Literal[
        "command_failed",
        "expectation_mismatch",
        "timeout",
        "parse_error",
        "reference_error",
        "unknown",
    ]
    """Error type classification."""

    message: str
    """Human-readable error message."""

    expected: Any | None = None
    """Expected value (for expectation mismatches)."""

    actual: Any | None = None
    """Actual value received."""

    path: str | None = None
    """JSON path to the failing assertion."""

    cause: Exception | None = None
    """Original exception if available."""


@dataclass
class AssertionResult:
    """Result of a single assertion check."""

    path: str
    """Path being checked (e.g., 'data.items.length')."""

    matcher: str
    """Matcher used (e.g., 'equals', 'contains')."""

    passed: bool
    """Whether the assertion passed."""

    expected: Any
    """Expected value."""

    actual: Any
    """Actual value."""

    description: str | None = None
    """Human-readable description of the assertion."""


@dataclass
class StepResult:
    """Result of executing a single step in a scenario."""

    step_id: str
    """Step identifier."""

    command: str
    """Command that was invoked."""

    outcome: StepOutcome
    """Step execution outcome."""

    duration_ms: float
    """Execution duration in milliseconds."""

    assertions: list[AssertionResult] = field(default_factory=list)
    """Individual assertion results."""

    command_result: dict[str, Any] | None = None
    """Raw command result (if execution succeeded)."""

    error: StepError | None = None
    """Detailed error information (if outcome is fail/error)."""

    skipped_reason: str | None = None
    """Step was skipped due to previous failure."""

    follow: list[StepResult] | None = None
    """The calls a ``follow`` made after the refusal, in order: the recovery's call and, with
    ``thenRetry``, the repeated refused call. A failure among them fails this step."""


@dataclass
class ScenarioResult:
    """Result of executing an entire scenario."""

    scenario_path: str
    """Scenario file path."""

    job_name: str
    """Job name from the scenario."""

    outcome: ScenarioOutcome
    """Overall scenario outcome."""

    duration_ms: float
    """Total execution duration in milliseconds."""

    step_results: list[StepResult]
    """Results for each step."""

    passed_steps: int
    """Number of steps that passed."""

    failed_steps: int
    """Number of steps that failed."""

    skipped_steps: int
    """Number of steps that were skipped."""

    started_at: datetime
    """Timestamp when scenario started."""

    completed_at: datetime
    """Timestamp when scenario completed."""

    job_description: str | None = None
    """Job description."""

    fixture: str | None = None
    """Fixture that was used."""

    error: ScenarioError | None = None
    """Scenario-level error, such as an unsupported transport capability."""


@dataclass
class TestSummary:
    """Summary statistics for a test report."""

    total_scenarios: int = 0
    passed_scenarios: int = 0
    failed_scenarios: int = 0
    error_scenarios: int = 0
    total_steps: int = 0
    passed_steps: int = 0
    failed_steps: int = 0
    skipped_steps: int = 0
    pass_rate: float = 0.0


@dataclass
class TestReport:
    """Aggregated report for multiple scenarios."""

    title: str
    duration_ms: float
    scenarios: list[ScenarioResult]
    summary: TestSummary
    generated_at: datetime


# ============================================================================
# Factory Functions
# ============================================================================


def create_empty_summary() -> TestSummary:
    """Create an empty test summary."""
    return TestSummary()


def calculate_summary(scenarios: list[ScenarioResult]) -> TestSummary:
    """Calculate summary from scenario results."""
    summary = create_empty_summary()

    for scenario in scenarios:
        summary.total_scenarios += 1
        summary.total_steps += len(scenario.step_results)
        summary.passed_steps += scenario.passed_steps
        summary.failed_steps += scenario.failed_steps
        summary.skipped_steps += scenario.skipped_steps

        if scenario.outcome == "pass":
            summary.passed_scenarios += 1
        elif scenario.outcome in ("fail", "partial"):
            summary.failed_scenarios += 1
        elif scenario.outcome == "error":
            summary.error_scenarios += 1

    summary.pass_rate = (
        summary.passed_scenarios / summary.total_scenarios if summary.total_scenarios > 0 else 0.0
    )

    return summary


def create_step_error(
    error_type: Literal[
        "command_failed",
        "expectation_mismatch",
        "timeout",
        "parse_error",
        "reference_error",
        "unknown",
    ],
    message: str,
    **kwargs: Any,
) -> StepError:
    """Create a step error."""
    return StepError(type=error_type, message=message, **kwargs)


# ============================================================================
# Type Guards
# ============================================================================

_MATCHER_KEYS = frozenset(
    [
        "equals",
        "contains",
        "matches",
        "exists",
        "not_exists",
        "notExists",
        "length",
        "minLength",
        "maxLength",
        "includes",
        "containsMatch",
        "containsAll",
        "notContainsMatch",
        "every",
        "gte",
        "lte",
        "between",
    ]
)

# The TypeScript runner's matcher keys, in its order. Python's ``not_exists`` alias is not among
# them, so inside a recovery assertion, which both runners must read alike, it names a field.
TS_MATCHER_KEYS: tuple[str, ...] = (
    "equals",
    "contains",
    "matches",
    "exists",
    "notExists",
    "length",
    "minLength",
    "maxLength",
    "includes",
    "containsMatch",
    "containsAll",
    "notContainsMatch",
    "every",
    "gte",
    "lte",
    "between",
)


class InvalidExpectationError(ValueError):
    """Raised when a scenario expectation is malformed (for example a matcher
    object mixed with field keys, or a matcher given the wrong type of value)."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = problems


def _quote_list(keys: list[str]) -> str:
    return ", ".join(f"'{key}'" for key in keys)


def _is_finite_number(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        # An integer too large for a float is Infinity to JavaScript, so not finite.
        return False


def is_assertion_matcher(value: Any, path: str = "value") -> bool:
    """Check if a value is an AssertionMatcher-like dict.

    An object is a matcher only when every one of its keys is a matcher key.
    Mixing matcher keys with other keys raises ``ValueError`` so typos or
    ambiguous assertions are never silently ignored.
    """
    return is_matcher_with(value, path, _MATCHER_KEYS)


def is_matcher_with(value: Any, path: str, keys: Collection[str]) -> bool:
    """:func:`is_assertion_matcher` with ``keys`` as the matcher keys: :data:`TS_MATCHER_KEYS`
    reads a recovery assertion as the TypeScript runner does, worded in its key order."""
    if not isinstance(value, dict):
        return False
    names = list(value.keys())
    other_keys = [key for key in names if key not in keys]
    if len(other_keys) == len(names):
        return False
    if other_keys:
        matcher_keys = [key for key in names if key in keys]
        matcher_verb = "is a matcher key" if len(matcher_keys) == 1 else "are matcher keys"
        other_verb = "is" if len(other_keys) == 1 else "are"
        allowed = ", ".join(keys if isinstance(keys, tuple) else sorted(keys))
        raise ValueError(
            f"Invalid assertion at {path}: {_quote_list(matcher_keys)} {matcher_verb} "
            f"but {_quote_list(other_keys)} {other_verb} not. "
            f"Use only matcher keys ({allowed}), or nest field assertions in their own object. "
            "To compare against a literal object, use { equals: ... }."
        )
    return True


_EXACT_STEP_REFERENCE = re.compile(r"^\$\{\{\s*steps\[\d+\]\.(?:(?!\}\}).)+?\s*\}\}$")

_EXPLICIT_NULL = object()
"""Sentinel distinguishing an explicit JSON ``null`` (e.g. a resolved whole-block reference)
from an omitted optional field on :class:`Expectation`."""


def is_step_reference_string(value: Any) -> bool:
    """Whether ``value`` is an exact ``${{ steps[N].path }}`` step reference string."""
    return isinstance(value, str) and bool(_EXACT_STEP_REFERENCE.match(value))


def _matcher_value_problem(
    key: str, value: Any, *, allow_step_references: bool = False
) -> str | None:
    """What is wrong with one matcher's value, as the TypeScript runner judges it."""
    if allow_step_references and is_step_reference_string(value):
        return None
    if key == "contains":
        return None if isinstance(value, str) else "expects a string"
    if key == "matches":
        if not isinstance(value, str):
            return "expects a regular expression string"
        # A JavaScript regular expression, as the TypeScript runner reads it (js_regex.py).
        return compile_js_regex(value)[1]
    if key in ("exists", "notExists", "not_exists"):
        return None if isinstance(value, bool) else "expects true or false"
    if key in ("length", "minLength", "maxLength"):
        # As JavaScript's Number.isInteger: 2.0 is an integer.
        ok = _is_finite_number(value) and float(value).is_integer() and value >= 0
        return None if ok else "expects a non-negative integer"
    if key == "containsAll":
        # Worded as TypeScript words it.
        return None if isinstance(value, list) else "expects an array of expectations"
    if key in ("gte", "lte"):
        return None if _is_finite_number(value) else "expects a number"
    if key == "between":
        if not isinstance(value, (list, tuple)) or len(value) != 2:
            return "expects [min, max] with min <= max"
        lo, hi = value
        if allow_step_references and (is_step_reference_string(lo) or is_step_reference_string(hi)):
            lo_ok = _is_finite_number(lo) or is_step_reference_string(lo)
            hi_ok = _is_finite_number(hi) or is_step_reference_string(hi)
            return None if lo_ok and hi_ok else "expects [min, max] with min <= max"
        ok = _is_finite_number(lo) and _is_finite_number(hi) and lo <= hi
        return None if ok else "expects [min, max] with min <= max"
    return None  # equals, includes, containsMatch, notContainsMatch, every take any value


def _collect_problems(
    expected: dict[str, Any],
    base_path: str,
    problems: list[str],
    keys: Collection[str] = _MATCHER_KEYS,
    *,
    allow_step_references: bool = False,
) -> None:
    for key, value in expected.items():
        _collect_value_problems(
            value,
            f"{base_path}.{key}",
            problems,
            keys,
            allow_step_references=allow_step_references,
        )


def _collect_value_problems(
    value: Any,
    path: str,
    problems: list[str],
    keys: Collection[str] = _MATCHER_KEYS,
    *,
    allow_step_references: bool = False,
) -> None:
    try:
        matcher = is_matcher_with(value, path, keys)
    except ValueError as exc:
        problems.append(str(exc))
        return
    if matcher:
        for matcher_key, matcher_value in value.items():
            problem = _matcher_value_problem(
                matcher_key, matcher_value, allow_step_references=allow_step_references
            )
            if problem:
                problems.append(f"Invalid assertion at {path}: '{matcher_key}' {problem}")
            elif matcher_key in ("containsMatch", "notContainsMatch", "every"):
                _collect_value_problems(
                    matcher_value,
                    f"{path}.{matcher_key}",
                    problems,
                    keys,
                    allow_step_references=allow_step_references,
                )
            elif matcher_key == "containsAll" and isinstance(matcher_value, list):
                for index, item in enumerate(matcher_value):
                    _collect_value_problems(
                        item,
                        f"{path}.containsAll[{index}]",
                        problems,
                        keys,
                        allow_step_references=allow_step_references,
                    )
    elif isinstance(value, list):
        # Items of an array that holds objects are evaluated item by item, so check them too.
        for index, item in enumerate(value):
            _collect_value_problems(
                item,
                f"{path}[{index}]",
                problems,
                keys,
                allow_step_references=allow_step_references,
            )
    elif isinstance(value, dict):
        _collect_problems(value, path, problems, keys, allow_step_references=allow_step_references)


def find_expectation_problems(
    expectation: Expectation, *, allow_step_references: bool = False
) -> list[str]:
    """List every problem in an expectation that would otherwise be silently
    ignored (empty when valid): malformed data/metadata assertions, ``data`` assertions on
    an expected failure, and ``error`` assertions on an expected success.

    When ``allow_step_references`` is true (parse / static validation time), exact
    ``${{ steps[i]... }}`` strings are accepted for typed matcher values and assertion
    blocks because they resolve to typed values before :func:`evaluate_result` runs."""
    problems: list[str] = []
    if expectation.data is not None:
        if not expectation.success:
            problems.append("'data' assertions are only checked when 'success' is true")
        elif allow_step_references and is_step_reference_string(expectation.data):
            pass
        elif not isinstance(expectation.data, dict):
            problems.append("'data' must be an object")
        else:
            _collect_problems(
                expectation.data,
                "data",
                problems,
                allow_step_references=allow_step_references,
            )
    if expectation.metadata is not None:
        if allow_step_references and is_step_reference_string(expectation.metadata):
            pass
        elif not isinstance(expectation.metadata, dict):
            problems.append("'metadata' must be an object")
        else:
            _collect_problems(
                expectation.metadata,
                "metadata",
                problems,
                allow_step_references=allow_step_references,
            )
    if expectation.error is not None and expectation.success:
        problems.append("'error' assertions are only checked when 'success' is false")
    if expectation.error is not None:
        if not isinstance(expectation.error, dict):
            problems.append("'error' must be an object")
        else:
            if expectation.error.get("code") is not None and not isinstance(
                expectation.error.get("code"), str
            ):
                problems.append("'error.code' must be a string")
            if expectation.error.get("message") is not None and not isinstance(
                expectation.error.get("message"), str
            ):
                problems.append("'error.message' must be a string")
    recovery = expectation.error.get("recovery") if isinstance(expectation.error, dict) else None
    if recovery is not None:
        if allow_step_references and is_step_reference_string(recovery):
            pass
        elif isinstance(recovery, dict):
            # The top of a recovery holds its fields, never a matcher, and its matcher keys are
            # the TypeScript runner's, so both runners read a recovery assertion alike.
            _collect_problems(
                recovery,
                "error.recovery",
                problems,
                TS_MATCHER_KEYS,
                allow_step_references=allow_step_references,
            )
        else:
            problems.append("'error.recovery' must be an object of the recovery fields to check")
    details = expectation.error.get("details") if isinstance(expectation.error, dict) else None
    if details is not None:
        if allow_step_references and is_step_reference_string(details):
            pass
        elif not isinstance(details, dict):
            problems.append(
                "'error.details' must be an object of detail assertions or a matcher object"
            )
        else:
            _collect_value_problems(
                details,
                "error.details",
                problems,
                TS_MATCHER_KEYS,
                allow_step_references=allow_step_references,
            )
    suggestion = (
        expectation.error.get("suggestion") if isinstance(expectation.error, dict) else None
    )
    if suggestion is not None and not isinstance(suggestion, str):
        before = len(problems)
        # With the TypeScript runner's matcher keys, so both runners read a suggestion alike.
        _collect_problems(
            {"suggestion": suggestion},
            "error",
            problems,
            TS_MATCHER_KEYS,
            allow_step_references=allow_step_references,
        )
        if len(problems) == before and not is_matcher_with(
            suggestion, "error.suggestion", TS_MATCHER_KEYS
        ):
            problems.append("'error.suggestion' must be a string or a matcher object")
    if expectation.reasoning is not None and not isinstance(expectation.reasoning, str):
        problems.append("'reasoning' must be a string")
    if expectation.confidence is not None:
        if allow_step_references and is_step_reference_string(expectation.confidence):
            pass
        elif (
            not _is_finite_number(expectation.confidence)
            or expectation.confidence < 0
            or expectation.confidence > 1
        ):
            problems.append("'confidence' must be a number between 0 and 1")
    for field_name in ("alternatives", "warnings", "sources"):
        expected_collection = getattr(expectation, field_name)
        if expected_collection is None:
            continue
        if allow_step_references and is_step_reference_string(expected_collection):
            continue
        if isinstance(expected_collection, list):
            _collect_value_problems(
                expected_collection,
                field_name,
                problems,
                TS_MATCHER_KEYS,
                allow_step_references=allow_step_references,
            )
        elif isinstance(expected_collection, dict):
            before = len(problems)
            _collect_value_problems(
                expected_collection,
                field_name,
                problems,
                TS_MATCHER_KEYS,
                allow_step_references=allow_step_references,
            )
            if len(problems) == before and not is_matcher_with(
                expected_collection, field_name, TS_MATCHER_KEYS
            ):
                problems.append(f"'{field_name}' must be an array or a matcher object")
        else:
            problems.append(f"'{field_name}' must be an array or a matcher object")
    return problems


def is_scenario(value: Any) -> bool:
    """Check if a value is a valid Scenario-like object."""
    if not isinstance(value, dict):
        return False
    return (
        isinstance(value.get("name"), str)
        and isinstance(value.get("description"), str)
        and isinstance(value.get("job"), str)
        and isinstance(value.get("tags", []), list)
        and isinstance(value.get("steps"), list)
    )
