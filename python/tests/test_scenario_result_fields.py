"""Python tests for ``expect.warnings``, ``expect.alternatives``, ``expect.sources``,
and ``expect.error.details`` (#5257).

Language-neutral matcher, parser rejection, and multi-step execution cases live in
``spec/scenarios.json`` (loaded by ``tests/test_scenario_vectors.py``). This file pins the
regression where missing warnings previously passed silently, plus Python-specific behavior
across parsing, validation, ``allow_step_references``, reference resolution (including whole-block
``null`` references and unresolved references), ``follow.expect`` / ``follow.retry`` failures,
``TS_MATCHER_KEYS`` parity (``not_exists`` as a field name), and wire serialization of
:class:`~afd.CommandResult`.
"""

from __future__ import annotations

from typing import Any

import pytest

from afd import Alternative, CommandError, CommandResult, Source, Warning, failure, success
from afd.testing.scenarios import (
    Expectation,
    FollowExpectation,
    InProcessExecutor,
    InProcessExecutorConfig,
    ParseError,
    ParseSuccess,
    Scenario,
    Step,
    evaluate_result,
    find_expectation_problems,
    parse_scenario,
    validate_scenario,
)

HEADER = (
    "name: Result fields\n"
    "description: Expect warnings, alternatives, sources, details\n"
    "job: result-fields\n"
)


def _scenario_of(steps: list[Step]) -> Scenario:
    return Scenario(
        name="Result fields",
        description="Expect warnings, alternatives, sources, details",
        job="result-fields",
        steps=steps,
    )


@pytest.mark.asyncio
async def test_missing_expected_warnings_fails_scenario() -> None:
    """Regression test (#5257): a scenario asserting expected warnings must fail when the
    command result carries no warnings instead of silently dropping ``expect.warnings``."""
    parsed = parse_scenario(
        f"{HEADER}steps:\n"
        f"  - command: doc-draft\n"
        f"    expect:\n"
        f"      success: true\n"
        f"      warnings:\n"
        f"        containsMatch:\n"
        f"          code: OUTDATED_SOURCE\n"
    )
    assert isinstance(parsed, ParseSuccess), parsed

    async def handler(_command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
        return {"success": True, "data": {"id": "d1"}}

    result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
        parsed.scenario
    )
    assert result.outcome == "fail"
    assert result.step_results[0].outcome == "fail"
    assert any(
        a.path == "warnings" and a.matcher == "containsMatch" and not a.passed
        for a in result.step_results[0].assertions
    )


class TestParsingAndValidationParity:
    def test_allow_step_references_accepts_whole_block_and_matcher_refs(self) -> None:
        exp = Expectation(
            success=True,
            warnings="${{ steps[0].warnings }}",  # type: ignore[arg-type]
            alternatives={"minLength": "${{ steps[0].data.n }}"},
            sources="${{ steps[0].sources }}",  # type: ignore[arg-type]
        )
        assert find_expectation_problems(exp, allow_step_references=True) == []
        problems = find_expectation_problems(exp, allow_step_references=False)
        assert any("'warnings' must be an array or a matcher object" in p for p in problems)
        assert any("Invalid assertion at alternatives: 'minLength'" in p for p in problems)
        assert any("'sources' must be an array or a matcher object" in p for p in problems)

        err_exp = Expectation(
            success=False,
            error={"code": "ERR", "details": "${{ steps[0].error.details }}"},
        )
        assert find_expectation_problems(err_exp, allow_step_references=True) == []
        err_problems = find_expectation_problems(err_exp, allow_step_references=False)
        assert any(
            "'error.details' must be an object of detail assertions or a matcher object" in p
            for p in err_problems
        )

    def test_not_exists_snake_case_is_field_name_not_matcher_key(self) -> None:
        # Matches TypeScript: not_exists is not a matcher key in TS_MATCHER_KEYS.
        parsed_warnings = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: a-b\n"
            f"    expect:\n"
            f"      success: true\n"
            f"      warnings: {{ not_exists: true }}\n"
        )
        assert isinstance(parsed_warnings, ParseError)
        assert "'warnings' must be an array or a matcher object" in parsed_warnings.error

        # Inside error.details, not_exists names a detail field, not a matcher.
        exp = Expectation(success=False, error={"code": "E", "details": {"not_exists": True}})
        held = evaluate_result(
            {"success": False, "error": {"code": "E", "details": {"not_exists": True}}},
            exp,
        )
        assert held.passed
        missing = evaluate_result(
            {"success": False, "error": {"code": "E", "details": {"other": 1}}},
            exp,
        )
        assert not missing.passed
        assert [a.path for a in missing.assertions if not a.passed] == ["error.details.not_exists"]

    def test_empty_error_details_dict_checks_presence(self) -> None:
        exp = Expectation(success=False, error={"code": "E", "details": {}})
        assert evaluate_result(
            {"success": False, "error": {"code": "E", "details": {}}}, exp
        ).passed
        absent = evaluate_result({"success": False, "error": {"code": "E"}}, exp)
        assert not absent.passed
        assert [a.path for a in absent.assertions if not a.passed] == ["error.details"]

    def test_validate_scenario_checks_fields_and_forward_refs_in_step_and_follow(self) -> None:
        invalid_shape = validate_scenario(
            _scenario_of(
                [
                    Step(
                        command="a-b",
                        expect=Expectation(
                            success=False,
                            error={"code": "ERR", "details": "bad"},
                            warnings="bad",  # type: ignore[arg-type]
                        ),
                        follow=FollowExpectation(
                            expect=Expectation(
                                success=True,
                                alternatives={"notAMatcher": 1},
                            ),
                            retry=Expectation(
                                success=False,
                                error={"code": "ERR2", "details": [1, 2]},
                                sources=123,  # type: ignore[arg-type]
                            ),
                        ),
                    )
                ]
            )
        )
        assert not invalid_shape.valid
        assert any("'error.details' must be an object" in e for e in invalid_shape.errors)
        assert any(
            "'warnings' must be an array or a matcher object" in e for e in invalid_shape.errors
        )
        assert any(
            "Step 1 'follow.expect': 'alternatives' must be an array or a matcher object" in e
            for e in invalid_shape.errors
        )
        assert any(
            "Step 1 'follow.retry': 'error.details' must be an object" in e
            for e in invalid_shape.errors
        )
        assert any(
            "Step 1 'follow.retry': 'sources' must be an array or a matcher object" in e
            for e in invalid_shape.errors
        )

        forward = validate_scenario(
            _scenario_of(
                [
                    Step(
                        command="a-b",
                        expect=Expectation(
                            success=False,
                            error={"code": "E", "details": {"id": "${{ steps[1].data.id }}"}},
                            warnings=[{"code": "${{ steps[1].data.code }}"}],
                        ),
                        follow=FollowExpectation(
                            expect=Expectation(
                                success=True,
                                sources=[{"id": "${{ steps[1].data.src }}"}],
                            ),
                            retry=Expectation(
                                success=True,
                                alternatives=[{"reason": "${{ steps[1].data.reason }}"}],
                            ),
                        ),
                    ),
                    Step(command="c-d", expect=Expectation(success=True)),
                ]
            )
        )
        assert not forward.valid
        assert (
            forward.errors.count(
                "Step 1: Invalid reference to step 1 (can only reference earlier steps)"
            )
            == 4
        )


class TestExecutorAndWireIntegration:
    @pytest.mark.asyncio
    async def test_evaluates_pydantic_command_result_wire_form(self) -> None:
        parsed = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: draft-ok\n"
            f"    expect:\n"
            f"      success: true\n"
            f"      warnings:\n"
            f"        containsMatch:\n"
            f"          code: STALE\n"
            f"          severity: caution\n"
            f"      alternatives:\n"
            f"        - reason: {{ contains: formal }}\n"
            f"          confidence: {{ gte: 0.7 }}\n"
            f"      sources:\n"
            f"        - type: document\n"
            f"          id: s1\n"
            f"  - command: draft-err\n"
            f"    expect:\n"
            f"      success: false\n"
            f"      error:\n"
            f"        code: INVALID\n"
            f"        details:\n"
            f"          field: title\n"
            f"          limits.max: 120\n"
        )
        assert isinstance(parsed, ParseSuccess), parsed

        async def handler(
            command: str, _input: dict[str, Any] | None
        ) -> CommandResult[dict[str, Any]]:
            if command == "draft-ok":
                return success(
                    {"text": "ok"},
                    warnings=[Warning(code="STALE", message="Old", severity="caution")],
                    alternatives=[
                        Alternative(
                            data={"text": "formal"},
                            reason="More formal",
                            confidence=0.8,
                        )
                    ],
                    sources=[Source(type="document", id="s1", title="Spec")],
                )
            return failure(
                CommandError(
                    code="INVALID",
                    message="Bad title",
                    details={"field": "title", "limits": {"max": 120}},
                )
            )

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        assert result.outcome == "pass", [
            (s.step_id, s.outcome, s.error.message if s.error else None)
            for s in result.step_results
        ]

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "step",
        [
            Step(
                command="second",
                expect=Expectation(
                    success=True, warnings=[{"code": "${{ steps[0].data.missing }}"}]
                ),
            ),
            Step(
                command="second",
                expect=Expectation(
                    success=True, alternatives=[{"reason": "${{ steps[0].data.missing }}"}]
                ),
            ),
            Step(
                command="second",
                expect=Expectation(success=True, sources="${{ steps[0].data.missing }}"),  # type: ignore[arg-type]
            ),
            Step(
                command="second",
                expect=Expectation(
                    success=False,
                    error={"code": "E", "details": {"id": "${{ steps[0].data.missing }}"}},
                ),
            ),
            Step(
                command="second",
                expect=Expectation(success=False, error={"code": "E"}),
                follow=FollowExpectation(
                    expect=Expectation(
                        success=True, warnings=[{"code": "${{ steps[0].data.missing }}"}]
                    )
                ),
            ),
            Step(
                command="second",
                expect=Expectation(success=False, error={"code": "E"}),
                follow=FollowExpectation(
                    retry=Expectation(
                        success=False,
                        error={"code": "E2", "details": {"id": "${{ steps[0].data.missing }}"}},
                    )
                ),
            ),
        ],
    )
    async def test_unresolved_reference_fails_before_dispatch(self, step: Step) -> None:
        dispatched: list[str] = []

        async def handler(command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            dispatched.append(command)
            return {"success": True, "data": {"ok": True}}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of([Step(command="first", expect=Expectation(success=True)), step])
        )
        assert result.outcome != "pass"
        step_result = result.step_results[1]
        assert step_result.outcome == "error"
        assert step_result.error is not None
        assert step_result.error.type == "reference_error"
        assert dispatched == ["first"]

    @pytest.mark.asyncio
    async def test_follow_expect_and_retry_fail_when_warnings_or_details_mismatch(self) -> None:
        prepared = False

        async def handler(command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            nonlocal prepared
            if command == "prep":
                prepared = True
                return {"success": True, "data": {}}
            if not prepared:
                return {
                    "success": False,
                    "error": {
                        "code": "NEEDS_PREP",
                        "message": "Prep first",
                        "recovery": {"kind": "call", "command": "prep", "thenRetry": True},
                    },
                }
            return {
                "success": False,
                "error": {"code": "QUOTA", "message": "No quota", "details": {"remaining": 5}},
            }

        # follow.expect requires a warning that prep does not return
        fail_follow_expect = await InProcessExecutor(
            InProcessExecutorConfig(handler=handler)
        ).execute(
            _scenario_of(
                [
                    Step(
                        command="gated",
                        expect=Expectation(success=False, error={"code": "NEEDS_PREP"}),
                        follow=FollowExpectation(
                            expect=Expectation(
                                success=True,
                                warnings={"containsMatch": {"code": "EXPECTED_WARN"}},
                            ),
                            retry=Expectation(
                                success=False,
                                error={"code": "QUOTA", "details": {"remaining": 5}},
                            ),
                        ),
                    )
                ]
            )
        )
        assert fail_follow_expect.outcome == "fail"
        assert fail_follow_expect.step_results[0].error is not None
        assert "warnings" in fail_follow_expect.step_results[0].error.message

        # follow.retry requires error.details.remaining == 0, actual is 5
        prepared = False
        fail_follow_retry = await InProcessExecutor(
            InProcessExecutorConfig(handler=handler)
        ).execute(
            _scenario_of(
                [
                    Step(
                        command="gated",
                        expect=Expectation(success=False, error={"code": "NEEDS_PREP"}),
                        follow=FollowExpectation(
                            expect=Expectation(success=True),
                            retry=Expectation(
                                success=False,
                                error={"code": "QUOTA", "details": {"remaining": 0}},
                            ),
                        ),
                    )
                ]
            )
        )
        assert fail_follow_retry.outcome == "fail"
        assert fail_follow_retry.step_results[0].error is not None
        assert "error.details.remaining" in fail_follow_retry.step_results[0].error.message
