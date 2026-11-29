"""Edge cases where the Python scenario runner reads and words a scenario as the TypeScript
runner (``packages/testing``) does (#2608): a malformed ``expect.error.suggestion``, the
regular-expression dialect of ``matches``, ``not_exists`` inside a recovery assertion, and how
an unreadable recovery's numbers are printed.

Each expected message is the TypeScript runner's, word for word.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd.testing.scenarios import (
    Expectation,
    InProcessExecutor,
    InProcessExecutorConfig,
    ParseError,
    evaluate_result,
    parse_scenario,
)
from afd.testing.scenarios.executor import _js_number
from afd.testing.scenarios.js_regex import INVALID, compile_js_regex

# The verdicts packages/testing/src/runner/js-regex-cases.test.ts proves against JavaScript.
JS_CASES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "packages"
        / "testing"
        / "src"
        / "runner"
        / "fixtures"
        / "js-regex-cases.json"
    ).read_text(encoding="utf-8")
)


def refused(error: str, *, follow: bool = False) -> str:
    """A one-step scenario whose step expects a refusal with ``error`` (YAML, indented)."""
    if follow:
        return (
            "name: t\ndescription: t\njob: t\nsteps:\n  - command: add\n"
            "    expect: { success: false }\n    follow:\n      expect:\n"
            "        success: false\n        error:\n"
            + "\n".join(f"  {line}" for line in error.splitlines())
            + "\n"
        )
    return (
        "name: t\ndescription: t\njob: t\nsteps:\n  - command: add\n    expect:\n"
        f"      success: false\n      error:\n{error}\n"
    )


MATCHER_KEYS = (
    "equals, contains, matches, exists, notExists, length, minLength, maxLength, includes, "
    "containsMatch, containsAll, notContainsMatch, every, gte, lte, between"
)


class TestMalformedSuggestion:
    @pytest.mark.parametrize(
        ("suggestion", "message"),
        [
            (
                "{ contains: 3 }",
                "Invalid assertion at error.suggestion: 'contains' expects a string",
            ),
            (
                '{ matches: "(" }',
                "Invalid assertion at error.suggestion: 'matches' is not a valid regular expression",
            ),
            ("{ foo: 1 }", "'error.suggestion' must be a string or a matcher object"),
            ("[a]", "'error.suggestion' must be a string or a matcher object"),
            ("{}", "'error.suggestion' must be a string or a matcher object"),
            (
                "{ foo: { contains: 3 } }",
                "Invalid assertion at error.suggestion.foo: 'contains' expects a string",
            ),
        ],
    )
    def test_is_worded_as_typescript_words_it(self, suggestion: str, message: str) -> None:
        parsed = parse_scenario(refused(f"        suggestion: {suggestion}"))
        assert isinstance(parsed, ParseError)
        assert parsed.error == f"Step 1: {message}"

    def test_mixed_keys_are_worded_as_typescript_words_them(self) -> None:
        parsed = parse_scenario(refused("        suggestion: { contains: a, matchs: b }"))
        assert isinstance(parsed, ParseError)
        assert parsed.error == (
            "Step 1: Invalid assertion at error.suggestion: 'contains' is a matcher key but "
            f"'matchs' is not. Use only matcher keys ({MATCHER_KEYS}), or nest field assertions "
            "in their own object. To compare against a literal object, use { equals: ... }."
        )

    def test_not_exists_is_not_a_suggestion_matcher(self) -> None:
        # As in TypeScript: not_exists is no matcher key there, so this is no matcher.
        parsed = parse_scenario(refused("        suggestion: { not_exists: true }"))
        assert isinstance(parsed, ParseError)
        assert parsed.error == "Step 1: 'error.suggestion' must be a string or a matcher object"

    def test_nested_matchers_read_not_exists_as_a_field(self) -> None:
        # every's sub-expectation is read with TypeScript's keys in a suggestion too.
        expected = Expectation(
            success=False, error={"suggestion": {"every": {"not_exists": True, "foo": 1}}}
        )
        actual = {"success": False, "error": {"suggestion": [{"not_exists": True, "foo": 1}]}}
        assert evaluate_result(actual, expected).passed

    def test_names_follow_expect_once(self) -> None:
        parsed = parse_scenario(refused("        suggestion: { contains: 3 }", follow=True))
        assert isinstance(parsed, ParseError)
        assert parsed.error == (
            "Step 1 'follow.expect': Invalid assertion at error.suggestion: 'contains' expects a "
            "string"
        )


class TestMatchesDialect:
    """``matches`` takes a JavaScript regular expression in both runners."""

    def test_accepts_javascript_named_groups(self) -> None:
        parsed = parse_scenario(
            refused('        recovery: { command: { matches: "^(?<verb>[a-z]+)-\\\\k<verb>$" } }')
        )
        assert parsed.success, parsed

    @pytest.mark.parametrize("pattern", ["(?P<a>x)", "(?P<a>x)(?P=a)"])
    def test_refuses_python_only_named_groups(self, pattern: str) -> None:
        parsed = parse_scenario(
            refused(f'        recovery: {{ command: {{ matches: "{pattern}" }} }}')
        )
        assert isinstance(parsed, ParseError)
        assert parsed.error == (
            "Step 1: Invalid assertion at error.recovery.command: 'matches' is not a valid "
            "regular expression"
        )

    @pytest.mark.parametrize(
        ("pattern", "value", "passed"),
        [
            ("^(?<verb>[a-z]+)-\\k<verb>$", "list-list", True),
            ("^(?<verb>[a-z]+)-\\k<verb>$", "list-show", False),
            ("(?<=a)b", "ab", True),
            ("(?<!a)b", "ab", False),
            # Inside a class or after an escaped parenthesis, (?< is not a group.
            ("^[(?<a>]$", "P", False),
            ("\\(?<a>x\\)", "(?<a>x)", True),
            # Without named groups, \k is the letter k, as in JavaScript.
            ("\\k", "k", True),
            # [] matches nothing and [^] anything, as in JavaScript.
            ("a[]b]", "ab]", False),
            ("a[^]b", "a\nb", True),
        ],
    )
    def test_evaluates_as_javascript_does(self, pattern: str, value: str, passed: bool) -> None:
        result = evaluate_result(
            {"success": True, "data": {"s": value}},
            Expectation(success=True, data={"s": {"matches": pattern}}),
        )
        assert result.passed is passed, pattern

    @pytest.mark.parametrize(
        "case", JS_CASES["cases"], ids=[case["pattern"] for case in JS_CASES["cases"]]
    )
    def test_gives_javascripts_verdicts(self, case: dict[str, Any]) -> None:
        regex, problem = compile_js_regex(case["pattern"])
        if not case["valid"]:
            assert (regex, problem) == (None, INVALID)
            return
        if case.get("pythonUnsupported"):
            # Refused, never given another verdict, and never called invalid.
            assert regex is None
            assert problem is not None and problem != INVALID
            return
        assert regex is not None, problem
        for value in case["match"]:
            assert regex.test(value), value
        for value in case["miss"]:
            assert not regex.test(value), value

    def test_refuses_what_it_cannot_match_alike_in_its_own_words(self) -> None:
        parsed = parse_scenario(refused('        recovery: { command: { matches: "(?<=a+)b" } }'))
        assert isinstance(parsed, ParseError)
        assert parsed.error == (
            "Step 1: Invalid assertion at error.recovery.command: 'matches' uses a look-behind "
            "of varying width, which the Python runner cannot match as JavaScript does; write it "
            "with syntax both runners read alike"
        )


class TestNotExistsInRecovery:
    """To the TypeScript runner ``not_exists`` is not a matcher key, so in a recovery assertion
    it names a field of the recovery."""

    def test_parses_as_a_field_name(self) -> None:
        parsed = parse_scenario(refused("        recovery: { command: { not_exists: true } }"))
        assert parsed.success, parsed

    def test_is_checked_as_a_field(self) -> None:
        expected = Expectation(success=False, error={"recovery": {"input": {"not_exists": True}}})
        recovery = {"kind": "call", "command": "list", "input": {"not_exists": True}}
        held = evaluate_result({"success": False, "error": {"recovery": recovery}}, expected)
        assert held.passed, held.assertions
        missing = evaluate_result(
            {"success": False, "error": {"recovery": {"kind": "call", "command": "list"}}},
            expected,
        )
        assert not missing.passed
        assert [a.path for a in missing.assertions if not a.passed] == [
            "error.recovery.input.not_exists"
        ]

    def test_is_a_field_inside_a_nested_matcher_too(self) -> None:
        # containsMatch's sub-expectation is read with TypeScript's keys inside a recovery.
        expected = Expectation(
            success=False,
            error={"recovery": {"input": {"tags": {"containsMatch": {"not_exists": True}}}}},
        )
        recovery = {"kind": "call", "command": "list", "input": {"tags": [{"not_exists": True}]}}
        held = evaluate_result({"success": False, "error": {"recovery": recovery}}, expected)
        assert held.passed, held.assertions
        recovery["input"] = {"tags": [{"other": 1}]}
        missing = evaluate_result({"success": False, "error": {"recovery": recovery}}, expected)
        assert not missing.passed

    def test_mixed_with_a_matcher_is_still_refused(self) -> None:
        parsed = parse_scenario(
            refused("        recovery: { command: { not_exists: true, equals: 1 } }")
        )
        assert isinstance(parsed, ParseError)
        assert parsed.error == (
            "Step 1: Invalid assertion at error.recovery.command: 'equals' is a matcher key but "
            f"'not_exists' is not. Use only matcher keys ({MATCHER_KEYS}), or nest field "
            "assertions in their own object. To compare against a literal object, use "
            "{ equals: ... }."
        )

    def test_stays_a_matcher_in_data(self) -> None:
        result = evaluate_result(
            {"success": True, "data": {}},
            Expectation(success=True, data={"gone": {"not_exists": True}}),
        )
        assert result.passed


class TestUnreadableRecoveryNumbers:
    @pytest.mark.parametrize(
        "case", JS_CASES["numbers"], ids=[case["printed"] for case in JS_CASES["numbers"]]
    )
    def test_formats_numbers_as_string_does(self, case: dict[str, Any]) -> None:
        # Every JavaScript number is a double, so read the value as one.
        assert _js_number(float(case["value"])) == case["printed"]

    @pytest.mark.parametrize(
        ("value", "printed"),
        [
            (1.0, "1"),
            (-0.0, "0"),
            (1.5, "1.5"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000"),
            (float("nan"), "null"),
            (float("inf"), "null"),
            (True, "true"),
            (7, "7"),
        ],
    )
    async def test_prints_numbers_as_javascript_does(self, value: Any, printed: str) -> None:
        recovery = {"bogus": value}  # no kind, so unreadable

        async def handler(_command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            return {
                "success": False,
                "error": {"code": "HELD", "message": "m", "recovery": recovery},
            }

        parsed = parse_scenario(refused("        recovery: { kind: call }"))
        assert parsed.success, parsed
        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        message = result.step_results[0].error.message
        assert message.endswith(f'; got {{"bogus":{printed}}}')

    async def test_prints_a_bare_whole_float_without_a_fraction(self) -> None:
        async def handler(_command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            return {"success": False, "error": {"code": "HELD", "message": "m", "recovery": 2.0}}

        parsed = parse_scenario(refused("        recovery: { kind: call }"))
        assert parsed.success, parsed
        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        assert result.step_results[0].error.message.endswith("; got 2")
