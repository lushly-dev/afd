"""
Step Evaluator.

Compares actual command results against expected values defined in scenarios.
Supports various matchers: equals, contains, exists, length, gte, lte, etc.
"""

from __future__ import annotations

import json
import re
from collections.abc import Collection
from dataclasses import dataclass, field
from typing import Any

from afd.core.errors import is_command_recovery
from afd.testing.scenarios.js_regex import compile_js_regex
from afd.testing.scenarios.types import (
    _MATCHER_KEYS,
    TS_MATCHER_KEYS,
    AssertionResult,
    Expectation,
    InvalidExpectationError,
    StepError,
    find_expectation_problems,
    is_matcher_with,
)

# ============================================================================
# Evaluation Result Types
# ============================================================================


@dataclass
class EvaluationResult:
    """Result of evaluating a command result against an expectation."""

    passed: bool
    """Whether all assertions passed."""

    assertions: list[AssertionResult] = field(default_factory=list)
    """Individual assertion results."""

    error: StepError | None = None
    """Overall error if evaluation failed for unexpected reasons."""


# ============================================================================
# Main Evaluation Function
# ============================================================================


def evaluate_result(actual: dict[str, Any], expected: Expectation) -> EvaluationResult:
    """Evaluate a command result against an expectation.

    Args:
        actual: The actual CommandResult (as dict) from executing a command.
        expected: The Expectation from the scenario.

    Returns:
        EvaluationResult with pass/fail status and detailed assertions.

    Raises:
        InvalidExpectationError: When an assertion is malformed, such as a
            matcher object mixed with other keys or a matcher given the wrong
            type.
    """
    problems = find_expectation_problems(expected)
    if problems:
        raise InvalidExpectationError(problems)

    assertions: list[AssertionResult] = []
    all_passed = True

    # Check success status
    success_assertion = _evaluate_assertion(
        "success", actual.get("success"), expected.success, "equals"
    )
    assertions.append(success_assertion)
    if not success_assertion.passed:
        all_passed = False

    # If expecting success, check data assertions
    if expected.success and expected.data:
        data_assertions = _evaluate_data_assertions(actual.get("data"), expected.data, "data")
        for assertion in data_assertions:
            assertions.append(assertion)
            if not assertion.passed:
                all_passed = False

    # Metadata is checked on a success or a failure
    if expected.metadata is not None:
        metadata_assertions = _evaluate_data_assertions(
            actual.get("metadata"), expected.metadata, "metadata"
        )
        for assertion in metadata_assertions:
            assertions.append(assertion)
            if not assertion.passed:
                all_passed = False

    # If expecting failure, check error assertions
    if not expected.success and expected.error:
        actual_error = actual.get("error")
        error_dict = actual_error if isinstance(actual_error, dict) else {}

        if expected.error.get("code"):
            code_assertion = _evaluate_assertion(
                "error.code", error_dict.get("code"), expected.error["code"], "equals"
            )
            assertions.append(code_assertion)
            if not code_assertion.passed:
                all_passed = False

        if expected.error.get("message"):
            msg_assertion = _evaluate_assertion(
                "error.message", error_dict.get("message"), expected.error["message"], "contains"
            )
            assertions.append(msg_assertion)
            if not msg_assertion.passed:
                all_passed = False

        expected_recovery = expected.error.get("recovery")
        if expected_recovery is not None:
            actual_recovery = error_dict.get("recovery")
            if actual_recovery is None:
                recovery_assertions = [_absent_assertion("error.recovery", expected_recovery)]
            elif not is_command_recovery(actual_recovery):
                recovery_assertions = [_unreadable_recovery(actual_recovery, expected_recovery)]
            else:
                # With the TypeScript runner's matcher keys, so not_exists names a field here.
                recovery_assertions = _evaluate_data_assertions(
                    actual_recovery, expected_recovery, "error.recovery", TS_MATCHER_KEYS
                )
            for assertion in recovery_assertions:
                assertions.append(assertion)
                if not assertion.passed:
                    all_passed = False

        expected_details = expected.error.get("details")
        if expected_details is not None:
            actual_details = error_dict.get("details", _MISSING)
            if is_matcher_with(expected_details, "error.details", TS_MATCHER_KEYS):
                details_assertions = _evaluate_matcher_assertions(
                    "error.details", actual_details, expected_details, TS_MATCHER_KEYS
                )
            elif actual_details is None or actual_details is _MISSING:
                details_assertions = [
                    _evaluate_assertion("error.details", actual_details, True, "exists")
                ]
            else:
                details_assertions = _evaluate_data_assertions(
                    actual_details, expected_details, "error.details", TS_MATCHER_KEYS
                )
            for assertion in details_assertions:
                assertions.append(assertion)
                if not assertion.passed:
                    all_passed = False

        expected_suggestion = expected.error.get("suggestion")
        if expected_suggestion is not None:
            actual_suggestion = error_dict.get("suggestion")
            suggestion_assertions = (
                _evaluate_matcher_assertions(
                    "error.suggestion", actual_suggestion, expected_suggestion, TS_MATCHER_KEYS
                )
                if is_matcher_with(expected_suggestion, "error.suggestion", TS_MATCHER_KEYS)
                else [
                    _evaluate_assertion(
                        "error.suggestion", actual_suggestion, expected_suggestion, "contains"
                    )
                ]
            )
            for assertion in suggestion_assertions:
                assertions.append(assertion)
                if not assertion.passed:
                    all_passed = False

    # Check reasoning assertion
    if expected.reasoning is not None:
        reasoning_assertion = _evaluate_assertion(
            "reasoning", actual.get("reasoning"), expected.reasoning, "contains"
        )
        assertions.append(reasoning_assertion)
        if not reasoning_assertion.passed:
            all_passed = False

    # Check confidence threshold
    if expected.confidence is not None:
        confidence_assertion = _evaluate_assertion(
            "confidence", actual.get("confidence"), expected.confidence, "gte"
        )
        assertions.append(confidence_assertion)
        if not confidence_assertion.passed:
            all_passed = False

    # Check collection result fields (alternatives, warnings, sources)
    for field_name in ("alternatives", "warnings", "sources"):
        expected_collection = getattr(expected, field_name)
        if expected_collection is not None:
            actual_collection = actual.get(field_name, _MISSING)
            collection_assertions = _evaluate_value(
                field_name, actual_collection, expected_collection, TS_MATCHER_KEYS
            )
            for assertion in collection_assertions:
                assertions.append(assertion)
                if not assertion.passed:
                    all_passed = False

    return EvaluationResult(passed=all_passed, assertions=assertions)


# ============================================================================
# Data Assertion Evaluation
# ============================================================================


def _evaluate_data_assertions(
    actual: Any,
    expected: dict[str, Any],
    base_path: str,
    keys: Collection[str] = _MATCHER_KEYS,
) -> list[AssertionResult]:
    """Recursively evaluate data assertions using dot-notation paths."""
    results: list[AssertionResult] = []

    for key, expected_value in expected.items():
        path = f"{base_path}.{key}"
        results.extend(
            _evaluate_value(path, _lookup_value_at_path(actual, key), expected_value, keys)
        )

    return results


def _is_object_like(value: Any) -> bool:
    return isinstance(value, (dict, list))


def _evaluate_value(
    path: str, actual: Any, expected: Any, keys: Collection[str] = _MATCHER_KEYS
) -> list[AssertionResult]:
    """Evaluate one expected value: a matcher, a nested object of field assertions,
    a list holding objects (matched item by item), or a literal compared with deep equality."""
    if is_matcher_with(expected, path, keys):
        return _evaluate_matcher_assertions(path, actual, expected, keys)
    if isinstance(expected, list) and any(_is_object_like(item) for item in expected):
        return _evaluate_array_assertions(path, actual, expected, keys)
    if isinstance(expected, dict):
        return _evaluate_data_assertions(actual, expected, path, keys)
    return [_evaluate_assertion(path, actual, expected, "equals")]


def _evaluate_array_assertions(
    path: str, actual: Any, expected: list[Any], keys: Collection[str] = _MATCHER_KEYS
) -> list[AssertionResult]:
    """An expected list holding objects is matched item by item: the lists must be the same
    length, and each item is evaluated like any expected value, so an object item checks only
    the fields it names and may use matchers. A list of plain values is compared whole, and
    ``{ equals: [...] }`` compares any list literally."""
    if not isinstance(actual, list):
        if actual is _MISSING:
            received = "undefined"
        elif actual is None:
            received = "null"
        elif isinstance(actual, bool):
            received = "boolean"
        elif isinstance(actual, (int, float)):
            received = "number"
        elif isinstance(actual, str):
            received = "string"
        else:
            received = "object"
        return [
            AssertionResult(
                path=path,
                matcher="array",
                passed=False,
                expected=expected,
                actual=None if actual is _MISSING else actual,
                description=f"{path} expected an array, received {received}",
            )
        ]
    results: list[AssertionResult] = []
    if len(actual) != len(expected):
        results.append(_evaluate_assertion(path, actual, len(expected), "length"))
    shared = min(len(actual), len(expected))
    for index in range(shared):
        results.extend(_evaluate_value(f"{path}[{index}]", actual[index], expected[index], keys))
    return results


def _evaluate_matcher_assertions(
    path: str, actual: Any, matcher: dict[str, Any], keys: Collection[str] = _MATCHER_KEYS
) -> list[AssertionResult]:
    """Evaluate all matchers in an AssertionMatcher dict. ``keys`` are the matcher keys its
    sub-expectations (``containsMatch``, ``every`` and the like) are read with."""
    results: list[AssertionResult] = []

    if "equals" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["equals"], "equals"))

    if "contains" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["contains"], "contains"))

    if "matches" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["matches"], "matches"))

    if "exists" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["exists"], "exists"))

    not_exists_key = "notExists" if "notExists" in matcher else "not_exists"
    if not_exists_key in matcher:
        results.append(_evaluate_assertion(path, actual, matcher[not_exists_key], "notExists"))

    if "length" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["length"], "length"))

    if "minLength" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["minLength"], "minLength"))

    if "maxLength" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["maxLength"], "maxLength"))

    if "includes" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["includes"], "includes"))

    if "containsMatch" in matcher:
        results.append(
            _evaluate_assertion(path, actual, matcher["containsMatch"], "containsMatch", keys)
        )

    if "containsAll" in matcher:
        results.append(
            _evaluate_assertion(path, actual, matcher["containsAll"], "containsAll", keys)
        )

    if "notContainsMatch" in matcher:
        results.append(
            _evaluate_assertion(path, actual, matcher["notContainsMatch"], "notContainsMatch", keys)
        )

    if "every" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["every"], "every", keys))

    if "gte" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["gte"], "gte"))

    if "lte" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["lte"], "lte"))

    if "between" in matcher:
        results.append(_evaluate_assertion(path, actual, matcher["between"], "between"))

    return results


# ============================================================================
# Single Assertion Evaluation
# ============================================================================


def _evaluate_assertion(
    path: str,
    actual: Any,
    expected: Any,
    matcher: str,
    keys: Collection[str] = _MATCHER_KEYS,
) -> AssertionResult:
    """Evaluate a single assertion."""
    passed = _run_matcher(actual, expected, matcher, keys)
    reported_actual = None if actual is _MISSING else actual

    return AssertionResult(
        path=path,
        matcher=matcher,
        passed=passed,
        expected=expected,
        actual=reported_actual,
        description=describe_assertion(path, reported_actual, expected, matcher, passed),
    )


def _unreadable_recovery(actual: Any, expected: Any) -> AssertionResult:
    """A recovery that breaks ``$defs/recovery`` is one every reader drops (``spec/recovery.md``,
    rule 7), so asserting its fields would certify a step no caller sees."""
    return AssertionResult(
        path="error.recovery",
        matcher="readable",
        passed=False,
        expected=expected,
        actual=actual,
        description=(
            "error.recovery is unreadable: it breaks $defs/recovery, so a reader drops it "
            "(spec/recovery.md, rule 7)"
        ),
    )


def _absent_assertion(path: str, expected: Any) -> AssertionResult:
    """A failed assertion for a value the expectation names but the result does not hold."""
    return AssertionResult(
        path=path,
        matcher="exists",
        passed=False,
        expected=expected,
        actual=None,
        description=describe_assertion(path, None, True, "exists", False),
    )


def _run_matcher(
    actual: Any, expected: Any, matcher: str, keys: Collection[str] = _MATCHER_KEYS
) -> bool:
    """Run a matcher against actual and expected values."""
    if matcher == "equals":
        if actual is _MISSING:
            return False
        return _deep_equal(actual, expected)

    elif matcher == "contains":
        if isinstance(actual, str) and isinstance(expected, str):
            return expected in actual
        return False

    elif matcher == "matches":
        if isinstance(actual, str) and isinstance(expected, str):
            # A JavaScript regular expression, as the TypeScript runner reads it.
            regex, _ = compile_js_regex(expected)
            return regex is not None and regex.test(actual)
        return False

    elif matcher == "exists":
        present = actual is not None and actual is not _MISSING
        return present if expected is True else not present

    elif matcher == "notExists":
        absent = actual is None or actual is _MISSING
        return absent if expected is True else not absent

    elif matcher == "length":
        if isinstance(actual, (list, str)):
            return len(actual) == expected
        return False

    elif matcher == "minLength":
        if isinstance(actual, (list, str)):
            return len(actual) >= expected
        return False

    elif matcher == "maxLength":
        if isinstance(actual, (list, str)):
            return len(actual) <= expected
        return False

    elif matcher == "includes":
        if isinstance(actual, list):
            return any(_deep_equal(item, expected) for item in actual)
        return False

    elif matcher == "containsMatch":
        if isinstance(actual, list):
            return any(_matches_sub_expectation(item, expected, keys) for item in actual)
        return False

    elif matcher == "containsAll":
        if isinstance(actual, list) and isinstance(expected, list):
            return _matches_all_distinct(actual, expected, keys)
        return False

    elif matcher == "notContainsMatch":
        if isinstance(actual, list):
            return all(not _matches_sub_expectation(item, expected, keys) for item in actual)
        return False

    elif matcher == "every":
        if isinstance(actual, list):
            return all(_matches_sub_expectation(item, expected, keys) for item in actual)
        return False

    elif matcher == "gte":
        return (
            not isinstance(actual, bool)
            and not isinstance(expected, bool)
            and isinstance(actual, (int, float))
            and isinstance(expected, (int, float))
            and actual >= expected
        )

    elif matcher == "lte":
        return (
            not isinstance(actual, bool)
            and not isinstance(expected, bool)
            and isinstance(actual, (int, float))
            and isinstance(expected, (int, float))
            and actual <= expected
        )

    elif matcher == "between":
        if (
            not isinstance(actual, bool)
            and isinstance(actual, (int, float))
            and isinstance(expected, (list, tuple))
            and len(expected) == 2
        ):
            lo, hi = expected
            if (
                not isinstance(lo, bool)
                and not isinstance(hi, bool)
                and isinstance(lo, (int, float))
                and isinstance(hi, (int, float))
            ):
                return actual >= lo and actual <= hi
        return False

    return False


def describe_assertion(path: str, actual: Any, expected: Any, matcher: str, passed: bool) -> str:
    """Generate a human-readable description for an assertion."""
    status = "\u2713" if passed else "\u2717"
    actual_str = _format_value(actual)
    expected_str = _format_value(expected)

    if matcher == "equals":
        return f"{status} {path} equals {expected_str} (got {actual_str})"
    elif matcher == "contains":
        return f'{status} {path} contains "{expected}" (got {actual_str})'
    elif matcher == "matches":
        return f"{status} {path} matches /{expected}/ (got {actual_str})"
    elif matcher == "exists":
        label = "exists" if expected else "does not exist"
        return f"{status} {path} {label} (got {actual_str})"
    elif matcher == "notExists":
        label = "does not exist" if expected else "exists"
        return f"{status} {path} {label} (got {actual_str})"
    elif matcher == "length":
        actual_len = len(actual) if isinstance(actual, (list, str)) else type(actual).__name__
        return f"{status} {path}.length equals {expected} (got {actual_len})"
    elif matcher == "minLength":
        actual_len = len(actual) if isinstance(actual, (list, str)) else type(actual).__name__
        return f"{status} {path}.length >= {expected} (got {actual_len})"
    elif matcher == "maxLength":
        actual_len = len(actual) if isinstance(actual, (list, str)) else type(actual).__name__
        return f"{status} {path}.length <= {expected} (got {actual_len})"
    elif matcher == "includes":
        return f"{status} {path} includes {expected_str} (got {actual_str})"
    elif matcher == "containsMatch":
        return f"{status} {path} contains element matching {expected_str} (got {actual_str})"
    elif matcher == "containsAll":
        return (
            f"{status} {path} contains distinct elements matching {expected_str} (got {actual_str})"
        )
    elif matcher == "notContainsMatch":
        return f"{status} {path} contains no element matching {expected_str} (got {actual_str})"
    elif matcher == "every":
        return f"{status} every element of {path} matches {expected_str} (got {actual_str})"
    elif matcher == "gte":
        return f"{status} {path} >= {expected} (got {actual_str})"
    elif matcher == "lte":
        return f"{status} {path} <= {expected} (got {actual_str})"
    elif matcher == "between":
        if isinstance(expected, (list, tuple)) and len(expected) == 2:
            return f"{status} {path} between {expected[0]} and {expected[1]} (got {actual_str})"
        return f"{status} {path} between {expected} (got {actual_str})"
    else:
        return f"{status} {path}: {matcher}"


# ============================================================================
# Utility Functions
# ============================================================================


def _matches_sub_expectation(
    actual_item: Any, sub_expected: Any, keys: Collection[str] = _MATCHER_KEYS
) -> bool:
    """Whether one array element satisfies a recursive sub-expectation."""
    return all(result.passed for result in _evaluate_value("$", actual_item, sub_expected, keys))


def _matches_all_distinct(
    actual: list[Any], expected: list[Any], keys: Collection[str] = _MATCHER_KEYS
) -> bool:
    """Whether ``actual`` contains distinct elements matching each sub-expectation in ``expected``
    (order-independent maximum bipartite matching)."""
    if len(expected) == 0:
        return True
    if len(actual) < len(expected):
        return False

    adjacency: list[list[int]] = []
    for sub_expected in expected:
        candidates = [
            idx
            for idx, item in enumerate(actual)
            if _matches_sub_expectation(item, sub_expected, keys)
        ]
        if not candidates:
            return False
        adjacency.append(candidates)

    matched_item_to_req: dict[int, int] = {}

    def try_assign(req_idx: int, visited: set[int]) -> bool:
        for item_idx in adjacency[req_idx]:
            if item_idx in visited:
                continue
            visited.add(item_idx)
            owner = matched_item_to_req.get(item_idx)
            if owner is None or try_assign(owner, visited):
                matched_item_to_req[item_idx] = req_idx
                return True
        return False

    return all(try_assign(req_idx, set()) for req_idx in range(len(expected)))


_MISSING = object()


def _lookup_value_at_path(obj: Any, path: str) -> Any:
    """Look up ``path`` inside ``obj``, returning :data:`_MISSING` when the path does not exist."""
    if obj is None:
        return _MISSING

    parts = path.split(".")
    current = obj

    for part in parts:
        if current is None:
            return _MISSING
        if isinstance(current, list):
            if part == "length":
                current = len(current)
                continue
            if re.fullmatch(r"\d+", part):
                index = int(part)
                if index < len(current):
                    current = current[index]
                    continue
            bracket_only = re.match(r"^\[(\d+)\]$", part)
            if bracket_only:
                index = int(bracket_only.group(1))
                if index < len(current):
                    current = current[index]
                    continue
            return _MISSING
        if not isinstance(current, dict):
            return _MISSING

        # Handle array index access like "items[0]" or "line-items[0]"
        array_match = re.match(r"^([^[\]]*)\[(\d+)\]$", part)
        if array_match:
            prop_name = array_match.group(1)
            index = int(array_match.group(2))
            if not prop_name or prop_name not in current:
                return _MISSING
            current = current[prop_name]
            if isinstance(current, list) and index < len(current):
                current = current[index]
            else:
                return _MISSING
        else:
            if part not in current:
                return _MISSING
            current = current[part]

    return current


def get_value_at_path(obj: Any, path: str) -> Any:
    """Get a value at a dot-notation path.

    Supports both bracket array index syntax (``items[0].name``) and numeric
    dot segments (``items.0.name``), matching TypeScript's ``getValueAtPath``.
    """
    value = _lookup_value_at_path(obj, path)
    return None if value is _MISSING else value


def _deep_equal(a: Any, b: Any) -> bool:
    """Deep equality check."""
    if a is b:
        return True

    if type(a) is not type(b):
        # Allow int/float comparison, but never treat bool as int
        if (
            isinstance(a, (int, float))
            and isinstance(b, (int, float))
            and not isinstance(a, bool)
            and not isinstance(b, bool)
        ):
            return a == b
        return False

    if isinstance(a, dict):
        if set(a.keys()) != set(b.keys()):
            return False
        return all(_deep_equal(a[k], b[k]) for k in a)

    if isinstance(a, list):
        if len(a) != len(b):
            return False
        return all(_deep_equal(ai, bi) for ai, bi in zip(a, b, strict=True))

    return a == b


def _format_value(value: Any) -> str:
    """Format a value for display in assertion descriptions."""
    if value is None:
        return "None"
    if isinstance(value, str):
        truncated = value[:50] + "..." if len(value) > 50 else value
        return f'"{truncated}"'
    if isinstance(value, (dict, list)):
        try:
            s = json.dumps(value)
            return s[:100] + "..." if len(s) > 100 else s
        except (TypeError, ValueError):
            return "[object]"
    return str(value)
