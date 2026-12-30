"""Tests for JTBD scenario testing system."""

from __future__ import annotations

import json
import os
import tempfile
from datetime import UTC, datetime
from io import StringIO

import pytest

from afd.core.actor import Actor
from afd.testing.scenarios import (
    AssertionResult,
    Expectation,
    FixtureConfig,
    # Executor
    InProcessExecutor,
    InProcessExecutorConfig,
    InvalidExpectationError,
    # Types
    Scenario,
    ScenarioResult,
    Step,
    StepError,
    StepReferenceError,
    StepResult,
    # Reporter
    TerminalReporter,
    TestReport,
    TestSummary,
    calculate_summary,
    # Factory functions
    create_empty_summary,
    create_json_reporter,
    create_reporter,
    create_step_error,
    create_verbose_reporter,
    # Evaluator
    evaluate_result,
    find_expectation_problems,
    get_value_at_path,
    # Type guards
    is_assertion_matcher,
    is_scenario,
    # Parser
    parse_scenario,
    parse_scenario_dir,
    parse_scenario_file,
    resolve_step_references,
    # Coverage
    scenario_coverage,
    validate_scenario,
)

# ============================================================================
# Parser Tests
# ============================================================================


class TestParser:
    def test_parse_valid_scenario(self):
        yaml_str = """
name: Create Todo
description: As a user, I create a todo
job: basic-workflow
tags: [smoke, p0]
steps:
  - command: todo-create
    input:
      title: Buy groceries
    expect:
      success: true
      data:
        title: Buy groceries
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        assert result.scenario.name == "Create Todo"
        assert result.scenario.description == "As a user, I create a todo"
        assert result.scenario.job == "basic-workflow"
        assert result.scenario.tags == ["smoke", "p0"]
        assert len(result.scenario.steps) == 1
        assert result.scenario.steps[0].command == "todo-create"
        assert result.scenario.steps[0].input == {"title": "Buy groceries"}
        assert result.scenario.steps[0].expect.success is True

    def test_parse_keeps_the_error_suggestion(self):
        yaml_str = """
name: Refuse a missing todo
description: As a user, I learn how to find the todo
job: basic-workflow
steps:
  - command: todo-get
    input: { id: none }
    expect:
      success: false
      error:
        code: NOT_FOUND
        suggestion: todo-list
  - command: todo-get
    input: { id: none }
    expect:
      success: false
      error:
        suggestion: { contains: todo-list }
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        assert result.scenario.steps[0].expect.error["suggestion"] == "todo-list"
        assert result.scenario.steps[1].expect.error["suggestion"] == {"contains": "todo-list"}
        bad = parse_scenario(yaml_str.replace("suggestion: todo-list", "suggestion: 3"))
        assert bad.success is False and "suggestion" in bad.error
        # Matchers are as strict as the TypeScript runner's: no stray keys, no bad values.
        for matcher in (
            "{ contains: todo-list, matchs: x }",
            "{ contains: 3 }",
            "{ matches: '(' }",
            "{}",
        ):
            refused = parse_scenario(
                yaml_str.replace("suggestion: { contains: todo-list }", f"suggestion: {matcher}")
            )
            assert refused.success is False, matcher
        no_keys = parse_scenario(
            yaml_str.replace("suggestion: { contains: todo-list }", "suggestion: { foo: 1 }")
        )
        # Worded as the TypeScript runner words it (#2608).
        assert "'error.suggestion' must be a string or a matcher object" in no_keys.error
        not_object = parse_scenario(
            yaml_str.replace("suggestion: { contains: todo-list }", "suggestion: [todo-list]")
        )
        assert "must be a string or a matcher object" in not_object.error
        equals = parse_scenario(
            yaml_str.replace(
                "suggestion: { contains: todo-list }", "suggestion: { equals: Run todo-list }"
            )
        )
        assert equals.success is True
        assert equals.scenario.steps[1].expect.error["suggestion"] == {"equals": "Run todo-list"}

    def test_parse_missing_name(self):
        yaml_str = """
description: Missing name
job: test
steps:
  - command: foo
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "name" in result.error

    def test_parse_missing_description(self):
        yaml_str = """
name: Test
job: test
steps:
  - command: foo
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "description" in result.error

    def test_parse_missing_job(self):
        yaml_str = """
name: Test
description: Desc
steps:
  - command: foo
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "job" in result.error

    def test_parse_missing_steps(self):
        yaml_str = """
name: Test
description: Desc
job: test
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "step" in result.error.lower()

    def test_parse_empty_steps(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps: []
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "step" in result.error.lower()

    def test_parse_step_missing_command(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "command" in result.error.lower()

    def test_parse_step_missing_expect(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - command: foo
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "expect" in result.error.lower()

    def test_parse_expect_missing_success(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - command: foo
    expect:
      data:
        id: 1
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "success" in result.error.lower()

    def test_parse_fixture(self):
        yaml_str = """
name: Test
description: Desc
job: test
fixture:
  file: data.json
  base: base.json
  overrides:
    key: value
steps:
  - command: foo
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        assert result.scenario.fixture is not None
        assert result.scenario.fixture.file == "data.json"
        assert result.scenario.fixture.base == "base.json"
        assert result.scenario.fixture.overrides == {"key": "value"}

    def test_parse_fixture_missing_file(self):
        yaml_str = """
name: Test
description: Desc
job: test
fixture:
  base: base.json
steps:
  - command: foo
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is False
        assert "file" in result.error.lower()

    def test_parse_verification(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - command: foo
    expect:
      success: true
verify:
  snapshot: expected.json
  assertions:
    - All todos are completed
  custom: verify.py
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        assert result.scenario.verify is not None
        assert result.scenario.verify.snapshot == "expected.json"
        assert result.scenario.verify.assertions == ["All todos are completed"]
        assert result.scenario.verify.custom == "verify.py"

    def test_parse_continue_on_failure(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - command: foo
    continueOnFailure: true
    expect:
      success: true
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        assert result.scenario.steps[0].continue_on_failure is True

    def test_parse_error_expectations(self):
        yaml_str = """
name: Test
description: Desc
job: test
steps:
  - command: foo
    expect:
      success: false
      error:
        code: NOT_FOUND
        message: Item not found
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        step = result.scenario.steps[0]
        assert step.expect.success is False
        assert step.expect.error == {"code": "NOT_FOUND", "message": "Item not found"}

    def test_parse_invalid_yaml(self):
        result = parse_scenario("{{invalid: yaml: [")
        assert result.success is False
        assert "YAML" in result.error or "parse" in result.error.lower()

    @pytest.mark.parametrize(
        "yaml_str",
        [
            "name: Bad Date\ndescription: d\njob: j\nsteps:\n  - command: c\n    input: {due: 2026-02-30}\n    expect: {success: true}\n",
            "name: Bad Bool\ndescription: d\njob: j\nsteps:\n  - command: c\n    input: {flag: !!bool maybe}\n    expect: {success: true}\n",
            "name: Bad Timestamp\ndescription: d\njob: j\nsteps:\n  - command: c\n    input: {at: !!timestamp foo}\n    expect: {success: true}\n",
            "[" * 1500,
        ],
    )
    def test_parse_invalid_calendar_date_returns_parse_error(self, yaml_str):
        result = parse_scenario(yaml_str, file_path="bad.scenario.yaml")
        assert result.success is False
        assert result.path == "bad.scenario.yaml"
        assert "YAML parse error" in result.error

    def test_parse_yaml_syntax_error_does_not_echo_source_contents(self):
        result = parse_scenario(
            "API_KEY: sk-secret-value: oops\n",
            file_path="leak.scenario.yaml",
        )
        assert result.success is False
        assert result.line == 1
        assert "YAML parse error" in result.error
        assert "sk-secret-value" not in result.error
        assert "API_KEY" not in result.error

    def test_parse_scenario_file_invalid_utf8_returns_parse_error(self, tmp_path):
        filepath = tmp_path / "bad-utf8.scenario.yaml"
        filepath.write_bytes(b"name: x\ndescription: d\njob: j\n# \xff\n")
        result = parse_scenario_file(str(filepath))
        assert result.success is False
        assert result.path == str(filepath)
        assert "Failed to read file" in result.error

    def test_parse_scenario_file_not_found(self):
        result = parse_scenario_file("/nonexistent/path.yaml")
        assert result.success is False
        assert "read" in result.error.lower() or "file" in result.error.lower()

    def test_parse_scenario_file_valid(self):
        yaml_content = """
name: File Test
description: Test from file
job: file-test
steps:
  - command: test-cmd
    expect:
      success: true
"""
        with tempfile.TemporaryDirectory() as tmpdir:
            filepath = os.path.join(tmpdir, "test.yaml")
            with open(filepath, "w") as f:
                f.write(yaml_content)
            result = parse_scenario_file(filepath)
            assert result.success is True
            assert result.scenario.name == "File Test"

    def test_parse_scenario_dir(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            for i in range(2):
                with open(os.path.join(tmpdir, f"test{i}.yaml"), "w") as f:
                    f.write(f"""
name: Test {i}
description: Desc {i}
job: test-job
steps:
  - command: cmd-{i}
    expect:
      success: true
""")

            results = parse_scenario_dir(tmpdir)
            assert len(results) == 2
            assert all(r.success for r in results)

    def test_parse_optional_fields(self):
        yaml_str = """
name: Full Test
description: All fields
job: full-test
version: "1.0"
isolation: chained
dependsOn: [setup-scenario]
timeout: 5000
tags: [integration]
steps:
  - command: test
    description: A test step
    expect:
      success: true
      reasoning: some reason
      confidence: 0.9
"""
        result = parse_scenario(yaml_str)
        assert result.success is True
        s = result.scenario
        assert s.version == "1.0"
        assert s.isolation == "chained"
        assert s.depends_on == ["setup-scenario"]
        assert s.timeout == 5000
        assert s.steps[0].description == "A test step"
        assert s.steps[0].expect.reasoning == "some reason"
        assert s.steps[0].expect.confidence == 0.9


# ============================================================================
# Evaluator Tests
# ============================================================================


class TestEvaluator:
    def test_success_match(self):
        actual = {"success": True, "data": {"id": 1}}
        expected = Expectation(success=True)
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_success_mismatch(self):
        actual = {"success": False, "error": {"code": "ERR"}}
        expected = Expectation(success=True)
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_data_equals(self):
        actual = {"success": True, "data": {"title": "Buy groceries", "count": 5}}
        expected = Expectation(success=True, data={"title": "Buy groceries", "count": 5})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_data_equals_mismatch(self):
        actual = {"success": True, "data": {"title": "Wrong"}}
        expected = Expectation(success=True, data={"title": "Right"})
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_contains_matcher(self):
        actual = {"success": True, "data": {"name": "Hello World"}}
        expected = Expectation(success=True, data={"name": {"contains": "World"}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_contains_matcher_fail(self):
        actual = {"success": True, "data": {"name": "Hello"}}
        expected = Expectation(success=True, data={"name": {"contains": "World"}})
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_matches_matcher(self):
        actual = {"success": True, "data": {"email": "test@example.com"}}
        expected = Expectation(success=True, data={"email": {"matches": r".+@.+\..+"}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_exists_matcher(self):
        actual = {"success": True, "data": {"id": 123, "name": None}}
        expected = Expectation(
            success=True,
            data={
                "id": {"exists": True},
                "name": {"exists": False},
            },
        )
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_not_exists_matcher(self):
        actual = {"success": True, "data": {"deleted": None}}
        expected = Expectation(success=True, data={"deleted": {"notExists": True}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_length_matcher(self):
        actual = {"success": True, "data": {"items": [1, 2, 3]}}
        expected = Expectation(success=True, data={"items": {"length": 3}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_length_matcher_string(self):
        actual = {"success": True, "data": {"code": "ABC"}}
        expected = Expectation(success=True, data={"code": {"length": 3}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_includes_matcher(self):
        actual = {"success": True, "data": {"tags": ["a", "b", "c"]}}
        expected = Expectation(success=True, data={"tags": {"includes": "b"}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_includes_matcher_fail(self):
        actual = {"success": True, "data": {"tags": ["a", "b"]}}
        expected = Expectation(success=True, data={"tags": {"includes": "z"}})
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_gte_matcher(self):
        actual = {"success": True, "data": {"count": 10}}
        expected = Expectation(success=True, data={"count": {"gte": 5}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_gte_matcher_equal(self):
        actual = {"success": True, "data": {"count": 5}}
        expected = Expectation(success=True, data={"count": {"gte": 5}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_lte_matcher(self):
        actual = {"success": True, "data": {"count": 3}}
        expected = Expectation(success=True, data={"count": {"lte": 5}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_between_matcher(self):
        actual = {"success": True, "data": {"score": 75}}
        expected = Expectation(success=True, data={"score": {"between": [50, 100]}})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_between_matcher_fail(self):
        actual = {"success": True, "data": {"score": 150}}
        expected = Expectation(success=True, data={"score": {"between": [50, 100]}})
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_error_code_assertion(self):
        actual = {"success": False, "error": {"code": "NOT_FOUND", "message": "Not found"}}
        expected = Expectation(success=False, error={"code": "NOT_FOUND", "message": None})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_error_message_contains(self):
        actual = {"success": False, "error": {"code": "ERR", "message": "Item not found in db"}}
        expected = Expectation(success=False, error={"code": None, "message": "not found"})
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_error_suggestion_contains_by_default(self):
        actual = {
            "success": False,
            "error": {"code": "ERR", "message": "m", "suggestion": "Run todo-list first"},
        }
        assert evaluate_result(
            actual, Expectation(success=False, error={"suggestion": "todo-list"})
        ).passed
        missing = evaluate_result(
            actual, Expectation(success=False, error={"suggestion": "todo-get"})
        )
        assert missing.passed is False
        assert [a.path for a in missing.assertions if not a.passed] == ["error.suggestion"]

    def test_error_suggestion_takes_a_matcher(self):
        actual = {"success": False, "error": {"code": "ERR", "suggestion": "Wait 5 seconds"}}
        assert evaluate_result(
            actual, Expectation(success=False, error={"suggestion": {"matches": r"Wait \d+"}})
        ).passed
        assert not evaluate_result(
            {"success": False, "error": {"code": "ERR"}},
            Expectation(success=False, error={"suggestion": {"exists": True}}),
        ).passed
        assert evaluate_result(
            actual, Expectation(success=False, error={"suggestion": {"equals": "Wait 5 seconds"}})
        ).passed
        assert not evaluate_result(
            actual, Expectation(success=False, error={"suggestion": {"equals": "Wait"}})
        ).passed

    def test_reasoning_assertion(self):
        actual = {"success": True, "data": {}, "reasoning": "Cache hit for user 123"}
        expected = Expectation(success=True, reasoning="Cache hit")
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_confidence_assertion(self):
        actual = {"success": True, "data": {}, "confidence": 0.95}
        expected = Expectation(success=True, confidence=0.9)
        result = evaluate_result(actual, expected)
        assert result.passed is True

    def test_confidence_assertion_fail(self):
        actual = {"success": True, "data": {}, "confidence": 0.5}
        expected = Expectation(success=True, confidence=0.9)
        result = evaluate_result(actual, expected)
        assert result.passed is False

    def test_nested_data_path(self):
        actual = {"success": True, "data": {"user": {"name": "Alice", "age": 30}}}
        expected = Expectation(success=True, data={"user": {"name": "Alice"}})
        result = evaluate_result(actual, expected)
        assert result.passed is True


class TestGetValueAtPath:
    def test_simple_path(self):
        assert get_value_at_path({"a": 1}, "a") == 1

    def test_nested_path(self):
        assert get_value_at_path({"a": {"b": {"c": 3}}}, "a.b.c") == 3

    def test_array_index(self):
        assert get_value_at_path({"items": [10, 20, 30]}, "items[1]") == 20

    def test_missing_path(self):
        assert get_value_at_path({"a": 1}, "b") is None

    def test_none_object(self):
        assert get_value_at_path(None, "a") is None

    def test_nested_array_access(self):
        obj = {"data": {"items": [{"name": "first"}, {"name": "second"}]}}
        assert get_value_at_path(obj, "data.items[0].name") == "first"


# ============================================================================
# Executor Tests
# ============================================================================


class TestInProcessExecutor:
    @staticmethod
    def _make_scenario(**kwargs):
        defaults = {
            "name": "Test",
            "description": "Test scenario",
            "job": "test-job",
            "steps": [
                Step(
                    command="test-cmd",
                    expect=Expectation(success=True),
                )
            ],
        }
        defaults.update(kwargs)
        return Scenario(**defaults)

    async def test_passing_scenario(self):
        async def handler(cmd, inp):
            return {"success": True, "data": {"id": 1}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario()
        result = await executor.execute(scenario)

        assert result.outcome == "pass"
        assert result.passed_steps == 1
        assert result.failed_steps == 0

    async def test_failing_scenario(self):
        async def handler(cmd, inp):
            return {"success": False, "error": {"code": "ERR"}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario()
        result = await executor.execute(scenario)

        assert result.outcome == "fail"
        assert result.failed_steps == 1

    async def test_report_list_type_at_step(self):
        async def handler(cmd, inp):
            return {"success": True, "data": {"items": "x"}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        expect = Expectation(success=True, data={"items": [{"id": 1}]})
        scenario = self._make_scenario(steps=[Step(command="item-list", expect=expect)])
        result = await executor.execute(scenario)

        assert (
            result.step_results[0].error.message == "data.items expected an array, received string"
        )

    async def test_stop_on_failure(self):
        call_count = 0

        async def handler(cmd, inp):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return {"success": False, "error": {"code": "ERR"}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler, stop_on_failure=True))
        scenario = self._make_scenario(
            steps=[
                Step(command="step1", expect=Expectation(success=True)),
                Step(command="step2", expect=Expectation(success=True)),
            ]
        )
        result = await executor.execute(scenario)

        assert result.outcome == "fail"
        assert result.failed_steps == 1
        assert result.skipped_steps == 1
        assert call_count == 1

    async def test_continue_on_failure(self):
        call_count = 0

        async def handler(cmd, inp):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return {"success": False, "error": {"code": "ERR"}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler, stop_on_failure=True))
        scenario = self._make_scenario(
            steps=[
                Step(
                    command="step1",
                    expect=Expectation(success=True),
                    continue_on_failure=True,
                ),
                Step(command="step2", expect=Expectation(success=True)),
            ]
        )
        result = await executor.execute(scenario)

        assert result.outcome == "partial"
        assert result.failed_steps == 1
        assert result.passed_steps == 1
        assert call_count == 2

    async def test_stop_on_failure_disabled(self):
        call_count = 0

        async def handler(cmd, inp):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return {"success": False, "error": {"code": "ERR"}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(
            InProcessExecutorConfig(handler=handler, stop_on_failure=False)
        )
        scenario = self._make_scenario(
            steps=[
                Step(command="step1", expect=Expectation(success=True)),
                Step(command="step2", expect=Expectation(success=True)),
            ]
        )
        result = await executor.execute(scenario)

        assert result.outcome == "partial"
        assert call_count == 2

    async def test_step_references_exact(self):
        """Exact reference preserves type (e.g., int stays int)."""

        async def handler(cmd, inp):
            if cmd == "create":
                return {"success": True, "data": {"id": 42}}
            if cmd == "get":
                return {"success": True, "data": {"id": inp["id"]}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario(
            steps=[
                Step(command="create", expect=Expectation(success=True)),
                Step(
                    command="get",
                    input={"id": "${{ steps[0].data.id }}"},
                    expect=Expectation(success=True, data={"id": 42}),
                ),
            ]
        )
        result = await executor.execute(scenario)
        assert result.outcome == "pass"

    async def test_step_references_embedded(self):
        """Embedded references are interpolated into strings."""

        async def handler(cmd, inp):
            if cmd == "create":
                return {"success": True, "data": {"id": 42}}
            if cmd == "log":
                return {"success": True, "data": {"msg": inp["message"]}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario(
            steps=[
                Step(command="create", expect=Expectation(success=True)),
                Step(
                    command="log",
                    input={"message": "Created item ${{ steps[0].data.id }}"},
                    expect=Expectation(success=True, data={"msg": "Created item 42"}),
                ),
            ]
        )
        result = await executor.execute(scenario)
        assert result.outcome == "pass"

    async def test_step_references_array_index(self):
        """Reference with array index access."""

        async def handler(cmd, inp):
            if cmd == "list":
                return {"success": True, "data": {"items": [{"name": "first"}, {"name": "second"}]}}
            if cmd == "get":
                return {"success": True, "data": {"name": inp["name"]}}
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario(
            steps=[
                Step(command="list", expect=Expectation(success=True)),
                Step(
                    command="get",
                    input={"name": "${{ steps[0].data.items[0].name }}"},
                    expect=Expectation(success=True, data={"name": "first"}),
                ),
            ]
        )
        result = await executor.execute(scenario)
        assert result.outcome == "pass"

    async def test_dry_run(self):
        call_count = 0

        async def handler(cmd, inp):
            nonlocal call_count
            call_count += 1
            return {"success": True, "data": {}}

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler, dry_run=True))
        scenario = self._make_scenario()
        result = await executor.execute(scenario)

        assert result.outcome == "pass"
        assert call_count == 0  # Handler should not be called

    async def test_callbacks(self):
        events: list[str] = []

        async def handler(cmd, inp):
            return {"success": True, "data": {}}

        executor = InProcessExecutor(
            InProcessExecutorConfig(
                handler=handler,
                on_scenario_start=lambda s: events.append("start"),
                on_step_complete=lambda s, r: events.append(f"step:{r.outcome}"),
                on_scenario_complete=lambda r: events.append(f"done:{r.outcome}"),
            )
        )
        scenario = self._make_scenario()
        await executor.execute(scenario)

        assert events == ["start", "step:pass", "done:pass"]

    async def test_handler_exception(self):
        async def handler(cmd, inp):
            raise RuntimeError("Something went wrong")

        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        scenario = self._make_scenario()
        result = await executor.execute(scenario)

        assert result.outcome == "fail"
        assert result.step_results[0].outcome == "error"
        assert "Something went wrong" in result.step_results[0].error.message


# ============================================================================
# Step Reference Resolution Tests
# ============================================================================


class TestStepReferences:
    def test_resolve_none_input(self):
        assert resolve_step_references(None, []) is None

    def test_resolve_no_refs(self):
        result = resolve_step_references({"key": "value"}, [])
        assert result == {"key": "value"}

    def test_resolve_exact_ref(self):
        outputs = [{"success": True, "data": {"id": 42}}]
        result = resolve_step_references({"id": "${{ steps[0].data.id }}"}, outputs)
        assert result["id"] == 42

    def test_resolve_embedded_ref(self):
        outputs = [{"success": True, "data": {"id": 42}}]
        result = resolve_step_references({"msg": "Item ${{ steps[0].data.id }} created"}, outputs)
        assert result["msg"] == "Item 42 created"

    def test_resolve_nested_dict(self):
        outputs = [{"success": True, "data": {"id": 1}}]
        result = resolve_step_references({"nested": {"ref": "${{ steps[0].data.id }}"}}, outputs)
        assert result["nested"]["ref"] == 1

    def test_resolve_list_values(self):
        outputs = [{"success": True, "data": {"id": 1}}]
        result = resolve_step_references({"ids": ["${{ steps[0].data.id }}"]}, outputs)
        assert result["ids"] == [1]

    def test_resolve_hyphenated_and_dot_array_paths(self):
        outputs = [
            {
                "success": True,
                "data": {
                    "line-items": [{"name": "Alpha"}, {"name": "Beta"}],
                    "matrix": [["x", "y"]],
                    "nullable": [None],
                    "not-an-array": {"0": {"name": "Object Entry"}},
                },
            }
        ]
        result = resolve_step_references(
            {
                "bracket": "${{ steps[0].data.line-items[0].name }}",
                "dot": "${{ steps[0].data.line-items.1.name }}",
                "bare": "${{ steps[0].data.line-items.[0].name }}",
                "nested": "${{ steps[0].data.matrix[0].[1] }}",
                "length": "${{ steps[0].data.line-items.length }}",
                "nullItem": "${{ steps[0].data.nullable[0] }}",
                "dictNumericKey": "${{ steps[0].data.not-an-array.0.name }}",
            },
            outputs,
        )
        assert result == {
            "bracket": "Alpha",
            "dot": "Beta",
            "bare": "Alpha",
            "nested": "y",
            "length": 2,
            "nullItem": None,
            "dictNumericKey": "Object Entry",
        }

    @pytest.mark.parametrize(
        "ref",
        [
            "${{ steps[0].data.line-items[99].name }}",
            "${{ steps[0].data.line-items.99.name }}",
            "${{ steps[0].data.line-items.[99].name }}",
            "${{ steps[0].data.line-items[-1].name }}",
            "${{ steps[0].data.line-items.-1.name }}",
            "${{ steps[0].data.line-items[foo].name }}",
            "${{ steps[0].data.line-items[0].missing }}",
            "${{ steps[0].data.missing-items[0].name }}",
            "${{ steps[0].data.not-an-array[0].name }}",
            "${{ steps[0].data.[0] }}",
            "${{ steps[0].data.nullable[0].name }}",
        ],
    )
    def test_unresolved_array_paths_raise(self, ref: str):
        outputs = [
            {
                "success": True,
                "data": {
                    "line-items": [{"name": "Alpha"}],
                    "nullable": [None],
                    "not-an-array": {"0": {"name": "Object Entry"}},
                },
            }
        ]
        with pytest.raises(StepReferenceError):
            resolve_step_references({"value": ref}, outputs)


# ============================================================================
# Validation Tests
# ============================================================================


class TestValidation:
    def test_valid_scenario(self):
        scenario = Scenario(
            name="Test",
            description="Desc",
            job="test",
            steps=[Step(command="cmd", expect=Expectation(success=True))],
        )
        result = validate_scenario(scenario)
        assert result.valid is True
        assert result.errors == []

    def test_missing_name(self):
        scenario = Scenario(
            name="",
            description="Desc",
            job="test",
            steps=[Step(command="cmd", expect=Expectation(success=True))],
        )
        result = validate_scenario(scenario)
        assert result.valid is False
        assert any("name" in e.lower() for e in result.errors)

    def test_no_steps(self):
        scenario = Scenario(
            name="Test",
            description="Desc",
            job="test",
            steps=[],
        )
        result = validate_scenario(scenario)
        assert result.valid is False
        assert any("step" in e.lower() for e in result.errors)

    def test_forward_reference_error(self):
        scenario = Scenario(
            name="Test",
            description="Desc",
            job="test",
            steps=[
                Step(
                    command="cmd",
                    input={"ref": "${{ steps[1].data.id }}"},
                    expect=Expectation(success=True),
                ),
                Step(command="cmd2", expect=Expectation(success=True)),
            ],
        )
        result = validate_scenario(scenario)
        assert result.valid is False
        assert any("reference" in e.lower() for e in result.errors)

    @pytest.mark.parametrize("scope", ["", "   ", [], 5, True])
    def test_refuses_invalid_step_scope(self, scope):
        step = Step(command="cmd", expect=Expectation(success=True), scope=scope)
        result = validate_scenario(
            Scenario(name="Test", description="Desc", job="test", steps=[step])
        )
        assert result.valid is False
        assert result.errors == ["Step 1 'scope' must be a non-empty string or an object"]

    @pytest.mark.parametrize(
        ("actor", "message"),
        [
            ("robot", "Step 1 'actor' must be a valid ActorKind"),
            (Actor(kind="robot"), "Step 1 'actor.kind' must be one of"),
            (Actor(kind="agent", id=5), "Step 1 'actor.id' must be a string"),
            (Actor(kind="agent", on_behalf_of=5), "Step 1 'actor.onBehalfOf' must be a string"),
            # The runner reads an Actor's attributes, so a step built in code can't pass a dict.
            ({"kind": "agent"}, "Step 1 'actor' must be an ActorKind string or an Actor"),
        ],
    )
    def test_refuses_invalid_step_actor(self, actor, message):
        step = Step(command="cmd", expect=Expectation(success=True), actor=actor)
        result = validate_scenario(
            Scenario(name="Test", description="Desc", job="test", steps=[step])
        )
        assert result.valid is False
        assert len(result.errors) == 1
        assert result.errors[0].startswith(message)

    @pytest.mark.parametrize(
        ("scope", "actor"),
        [
            ("workspace:personal", "agent"),
            ({"workspace": "personal"}, Actor(kind="agent", id="a1")),
            (None, None),
        ],
    )
    def test_accepts_valid_step_scope_and_actor(self, scope, actor):
        step = Step(command="cmd", expect=Expectation(success=True), scope=scope, actor=actor)
        result = validate_scenario(
            Scenario(name="Test", description="Desc", job="test", steps=[step])
        )
        assert result.errors == []

    def test_unknown_command_warning(self):
        scenario = Scenario(
            name="Test",
            description="Desc",
            job="test",
            steps=[Step(command="unknown-cmd", expect=Expectation(success=True))],
        )
        result = validate_scenario(scenario, known_commands=["known-cmd"])
        assert result.valid is True
        assert any("unknown" in w.lower() for w in result.warnings)

    def test_metadata(self):
        scenario = Scenario(
            name="Test",
            description="Desc",
            job="test",
            tags=["smoke"],
            fixture=FixtureConfig(file="data.json"),
            steps=[Step(command="cmd", expect=Expectation(success=True))],
        )
        result = validate_scenario(scenario)
        assert result.metadata["name"] == "Test"
        assert result.metadata["job"] == "test"
        assert result.metadata["step_count"] == 1
        assert result.metadata["has_fixture"] is True
        assert result.metadata["tags"] == ["smoke"]


# ============================================================================
# Coverage Tests
# ============================================================================


class TestCoverage:
    def _make_scenarios(self):
        s1 = Scenario(
            name="Create Todo",
            description="Create",
            job="crud",
            tags=["smoke"],
            steps=[
                Step(command="todo-create", expect=Expectation(success=True)),
                Step(command="todo-list", expect=Expectation(success=True)),
            ],
        )
        s2 = Scenario(
            name="Delete Todo",
            description="Delete",
            job="crud",
            tags=["smoke"],
            steps=[
                Step(command="todo-create", expect=Expectation(success=True)),
                Step(
                    command="todo-delete",
                    expect=Expectation(
                        success=False,
                        error={"code": "NOT_FOUND", "message": None},
                    ),
                ),
            ],
        )
        return [(s1, "create.yaml"), (s2, "delete.yaml")]

    def test_command_coverage(self):
        report = scenario_coverage(self._make_scenarios())
        assert report.summary.commands_tested == 3
        cmds = {c.command for c in report.command_coverage}
        assert cmds == {"todo-create", "todo-list", "todo-delete"}

    def test_command_step_count(self):
        report = scenario_coverage(self._make_scenarios())
        create_cov = next(c for c in report.command_coverage if c.command == "todo-create")
        assert create_cov.step_count == 2
        assert create_cov.scenario_count == 2

    def test_error_coverage(self):
        report = scenario_coverage(self._make_scenarios())
        assert report.summary.errors_tested == 1
        assert report.error_coverage[0].error_code == "NOT_FOUND"

    def test_job_coverage(self):
        report = scenario_coverage(self._make_scenarios())
        assert report.summary.jobs_count == 1
        assert report.job_coverage[0].job == "crud"
        assert report.job_coverage[0].scenario_count == 2

    def test_untested_commands(self):
        known = ["todo-create", "todo-list", "todo-delete", "todo-update"]
        report = scenario_coverage(self._make_scenarios(), known_commands=known)
        assert report.summary.commands_untested == ["todo-update"]
        assert report.summary.commands_coverage == 75.0

    def test_untested_errors(self):
        known_errors = ["NOT_FOUND", "VALIDATION_ERROR"]
        report = scenario_coverage(self._make_scenarios(), known_errors=known_errors)
        assert report.summary.errors_untested == ["VALIDATION_ERROR"]
        assert report.summary.errors_coverage == 50.0

    def test_repeated_errors_and_known_names_count_once(self):
        not_found = Expectation(success=False, error={"code": "NOT_FOUND"})
        scenario = Scenario(
            name="Missing Todo",
            description="Missing",
            job="crud",
            steps=[
                Step(command="todo-create", expect=Expectation(success=True)),
                Step(command="todo-get", expect=not_found),
                Step(command="todo-update", expect=not_found),
                Step(
                    command="todo-update",
                    expect=Expectation(success=False, error={"code": "CONFLICT"}),
                ),
            ],
        )
        report = scenario_coverage(
            [(scenario, "missing.yaml")],
            known_commands=["todo-create", "todo-list", " todo-list ", ""],
            known_errors=["NOT_FOUND", "VALIDATION_ERROR", "VALIDATION_ERROR"],
        )
        blank = scenario_coverage(
            [(scenario, "missing.yaml")], known_commands=[" "], known_errors=[""]
        )

        assert [(e.error_code, e.scenario_count, e.tested_in) for e in report.error_coverage] == [
            ("NOT_FOUND", 1, ["missing.yaml"]),
            ("CONFLICT", 1, ["missing.yaml"]),
        ]
        assert report.summary.commands_known == 2
        assert report.summary.commands_untested == ["todo-list"]
        assert report.summary.commands_coverage == 50.0
        assert report.summary.errors_known == 2
        assert report.summary.errors_untested == ["VALIDATION_ERROR"]
        assert report.summary.errors_coverage == 50.0
        assert blank.summary.commands_known is None
        assert blank.summary.commands_coverage is None
        assert blank.summary.errors_known is None
        assert blank.summary.errors_coverage is None

    def test_has_error_tests(self):
        report = scenario_coverage(self._make_scenarios())
        delete_cov = next(c for c in report.command_coverage if c.command == "todo-delete")
        assert delete_cov.has_error_tests is True
        list_cov = next(c for c in report.command_coverage if c.command == "todo-list")
        assert list_cov.has_error_tests is False


# ============================================================================
# Reporter Tests
# ============================================================================


class TestReporter:
    @staticmethod
    def _make_result(outcome="pass", **kwargs):
        now = datetime.now(UTC)
        defaults = {
            "scenario_path": "test.yaml",
            "job_name": "test-job",
            "outcome": outcome,
            "duration_ms": 100.0,
            "step_results": [
                StepResult(
                    step_id="step-1",
                    command="test-cmd",
                    outcome="pass",
                    duration_ms=50.0,
                    assertions=[
                        AssertionResult(
                            path="success",
                            matcher="equals",
                            passed=True,
                            expected=True,
                            actual=True,
                            description="\u2713 success equals True",
                        )
                    ],
                )
            ],
            "passed_steps": 1,
            "failed_steps": 0,
            "skipped_steps": 0,
            "started_at": now,
            "completed_at": now,
        }
        defaults.update(kwargs)
        return ScenarioResult(**defaults)

    def test_human_format(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        reporter.report_scenario(self._make_result())
        text = output.getvalue()
        assert "test-job" in text
        assert "1 passed" in text

    def test_json_format(self):
        output = StringIO()
        reporter = TerminalReporter(format="json", colors=False, output=output)
        reporter.report_scenario(self._make_result())
        data = json.loads(output.getvalue())
        assert data["job_name"] == "test-job"
        assert data["outcome"] == "pass"

    def test_verbose_shows_assertions(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", verbose=True, colors=False, output=output)
        reporter.report_scenario(self._make_result())
        text = output.getvalue()
        assert "test-cmd" in text

    def test_report_all_with_summary(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        reporter.report_all([self._make_result(), self._make_result()])
        text = output.getvalue()
        assert "Summary" in text
        assert "2 passed" in text

    def test_report_all_json(self):
        output = StringIO()
        reporter = TerminalReporter(format="json", colors=False, output=output)
        reporter.report_all([self._make_result()])
        data = json.loads(output.getvalue())
        assert isinstance(data, list)
        assert len(data) == 1

    def test_failed_scenario_shows_errors(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        result = self._make_result(
            outcome="fail",
            failed_steps=1,
            passed_steps=0,
            step_results=[
                StepResult(
                    step_id="step-1",
                    command="failing-cmd",
                    outcome="fail",
                    duration_ms=10.0,
                    assertions=[
                        AssertionResult(
                            path="success",
                            matcher="equals",
                            passed=False,
                            expected=True,
                            actual=False,
                            description="\u2717 success equals True (got False)",
                        )
                    ],
                    error=StepError(
                        type="expectation_mismatch",
                        message="success mismatch",
                    ),
                )
            ],
        )
        reporter.report_scenario(result)
        text = output.getvalue()
        assert "Failed steps" in text
        assert "failing-cmd" in text

        verbose_output = StringIO()
        TerminalReporter(
            format="human", verbose=True, colors=False, output=verbose_output
        ).report_scenario(result)
        for shown in ("failing-cmd", "success mismatch", "success equals True (got False)"):
            assert shown in text
            assert shown in verbose_output.getvalue()

    def test_step_progress(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        step = Step(command="test-cmd", expect=Expectation(success=True))
        step_result = StepResult(
            step_id="step-1",
            command="test-cmd",
            outcome="pass",
            duration_ms=25.0,
            assertions=[],
        )
        reporter.report_step_progress(step, step_result, 0, 3)
        text = output.getvalue()
        assert "[1/3]" in text
        assert "test-cmd" in text

    def test_scenario_start(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        reporter.report_scenario_start("my-job", "A description")
        text = output.getvalue()
        assert "my-job" in text
        assert "A description" in text

    def test_factory_functions(self):
        r1 = create_reporter()
        assert isinstance(r1, TerminalReporter)

        r2 = create_json_reporter()
        assert isinstance(r2, TerminalReporter)

        r3 = create_verbose_reporter()
        assert isinstance(r3, TerminalReporter)

    def test_duration_formatting(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        result = self._make_result(duration_ms=500)
        reporter.report_scenario(result)
        assert "500ms" in output.getvalue()

    def test_duration_seconds(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        result = self._make_result(duration_ms=2500)
        reporter.report_scenario(result)
        assert "2.5s" in output.getvalue()

    def test_test_report(self):
        output = StringIO()
        reporter = TerminalReporter(format="human", colors=False, output=output)
        now = datetime.now(UTC)
        report = TestReport(
            title="My Test Report",
            duration_ms=200.0,
            scenarios=[self._make_result()],
            summary=TestSummary(
                total_scenarios=1,
                passed_scenarios=1,
                total_steps=1,
                passed_steps=1,
                pass_rate=1.0,
            ),
            generated_at=now,
        )
        reporter.report_test_report(report)
        text = output.getvalue()
        assert "My Test Report" in text
        assert "Summary" in text
        assert "100.0%" in text


# ============================================================================
# Type Guard Tests
# ============================================================================


class _Terminal(StringIO):
    def isatty(self) -> bool:
        return True


class TestReporterColorDefault:
    """Human output is colored only on a terminal by default (#909)."""

    @staticmethod
    def _result():
        return TestReporter._make_result()

    def test_supports_color_reads_the_stream_and_environment(self):
        from afd.testing.scenarios.reporter import supports_color

        assert supports_color(_Terminal(), {}) is True
        assert supports_color(StringIO(), {}) is False
        assert supports_color(_Terminal(), {"NO_COLOR": "1"}) is False
        assert supports_color(_Terminal(), {"NO_COLOR": ""}) is True
        assert supports_color(StringIO(), {"FORCE_COLOR": "1"}) is True
        assert supports_color(StringIO(), {"FORCE_COLOR": ""}) is True
        assert supports_color(StringIO(), {"FORCE_COLOR": "1", "NO_COLOR": "1"}) is True
        assert supports_color(_Terminal(), {"FORCE_COLOR": "0"}) is False
        assert supports_color(_Terminal(), {"FORCE_COLOR": "false"}) is False
        assert supports_color(StringIO(), {"FORCE_COLOR": "true"}) is True
        assert supports_color(StringIO(), {"FORCE_COLOR": "3"}) is True
        assert supports_color(StringIO(), {"FORCE_COLOR": "yes"}) is False
        assert supports_color(_Terminal(), {"FORCE_COLOR": "yes"}) is True
        assert supports_color(_Terminal(), {"TERM": "dumb"}) is False
        assert supports_color(_Terminal(), {"TERM": "dumb", "FORCE_COLOR": "1"}) is True

    def test_no_ansi_codes_when_the_output_is_not_a_terminal(self, monkeypatch):
        monkeypatch.delenv("FORCE_COLOR", raising=False)
        monkeypatch.delenv("NO_COLOR", raising=False)
        monkeypatch.delenv("TERM", raising=False)
        output = StringIO()
        TerminalReporter(format="human", output=output).report_scenario(self._result())
        assert "1 passed" in output.getvalue()
        assert "\x1b[" not in output.getvalue()

    def test_a_terminal_is_colored_unless_colors_is_false(self, monkeypatch):
        monkeypatch.delenv("FORCE_COLOR", raising=False)
        monkeypatch.delenv("NO_COLOR", raising=False)
        monkeypatch.delenv("TERM", raising=False)
        colored = _Terminal()
        TerminalReporter(format="human", output=colored).report_scenario(self._result())
        assert "\x1b[" in colored.getvalue()
        plain = _Terminal()
        TerminalReporter(format="human", colors=False, output=plain).report_scenario(self._result())
        assert "\x1b[" not in plain.getvalue()

    def test_colors_true_colors_any_stream(self):
        output = StringIO()
        TerminalReporter(format="human", colors=True, output=output).report_scenario(self._result())
        assert "\x1b[" in output.getvalue()


class TestTypeGuards:
    def test_is_assertion_matcher_true(self):
        assert is_assertion_matcher({"contains": "foo"}) is True
        assert is_assertion_matcher({"gte": 5, "lte": 10}) is True
        assert is_assertion_matcher({"exists": True}) is True
        assert is_assertion_matcher({"notExists": True}) is True

    def test_is_assertion_matcher_false(self):
        assert is_assertion_matcher({"title": "foo"}) is False
        assert is_assertion_matcher("string") is False
        assert is_assertion_matcher(42) is False
        assert is_assertion_matcher(None) is False

    def test_is_scenario_true(self):
        assert (
            is_scenario(
                {
                    "name": "Test",
                    "description": "Desc",
                    "job": "test",
                    "steps": [],
                }
            )
            is True
        )

    def test_is_scenario_false(self):
        assert is_scenario({"name": "Test"}) is False
        assert is_scenario("string") is False
        assert is_scenario(None) is False


# ============================================================================
# Summary Factory Tests
# ============================================================================


class TestSummaryFactory:
    def test_create_empty_summary(self):
        s = create_empty_summary()
        assert s.total_scenarios == 0
        assert s.pass_rate == 0.0

    def test_calculate_summary(self):
        now = datetime.now(UTC)
        results = [
            ScenarioResult(
                scenario_path="a.yaml",
                job_name="j1",
                outcome="pass",
                duration_ms=100,
                step_results=[
                    StepResult(step_id="s1", command="c", outcome="pass", duration_ms=50),
                ],
                passed_steps=1,
                failed_steps=0,
                skipped_steps=0,
                started_at=now,
                completed_at=now,
            ),
            ScenarioResult(
                scenario_path="b.yaml",
                job_name="j2",
                outcome="fail",
                duration_ms=200,
                step_results=[
                    StepResult(step_id="s1", command="c", outcome="fail", duration_ms=100),
                ],
                passed_steps=0,
                failed_steps=1,
                skipped_steps=0,
                started_at=now,
                completed_at=now,
            ),
        ]
        summary = calculate_summary(results)
        assert summary.total_scenarios == 2
        assert summary.passed_scenarios == 1
        assert summary.failed_scenarios == 1
        assert summary.pass_rate == 0.5

    def test_create_step_error(self):
        err = create_step_error("command_failed", "Oops")
        assert err.type == "command_failed"
        assert err.message == "Oops"


# ============================================================================
# Lists of Objects & Strict Matcher Parity Tests (#2428)
# ============================================================================


class TestArraysHoldingObjects:
    """Mirrors packages/testing/src/runner/evaluator.test.ts 'arrays holding objects'."""

    VIOLATIONS = {
        "success": True,
        "data": {
            "violations": [
                {"number": 203, "rule": "several execution profiles: keep one execution profile"},
                {"number": 207, "rule": "execution:expert-escalation unassigned"},
            ],
            "staleClaims": [
                {"number": 208, "branch": "fix/cli-help", "expiresAt": "2026-11-20T00:00:00Z"},
            ],
            "ids": [1, 2],
        },
    }

    def _check(self, data: dict):
        return evaluate_result(self.VIOLATIONS, Expectation(success=True, data=data))

    def test_match_item_by_item_checking_only_named_fields(self):
        result = self._check(
            {
                "violations": [
                    {"number": 203, "rule": {"contains": "one execution"}},
                    {"number": 207},
                ],
                "staleClaims": [{"number": 208, "branch": "fix/cli-help"}],
            }
        )
        assert result.passed is True
        assert [a.path for a in result.assertions] == [
            "success",
            "data.violations[0].number",
            "data.violations[0].rule",
            "data.violations[1].number",
            "data.staleClaims[0].number",
            "data.staleClaims[0].branch",
        ]

    def test_fail_on_wrong_field_or_matcher_naming_item(self):
        result = self._check(
            {
                "violations": [
                    {"number": 203, "rule": {"contains": "two"}},
                    {"number": 207},
                ]
            }
        )
        assert result.passed is False
        failed = [a for a in result.assertions if not a.passed]
        assert [a.path for a in failed] == ["data.violations[0].rule"]

    def test_fail_on_different_length_still_checking_shared_items(self):
        result = self._check({"violations": [{"number": 203}]})
        assert result.passed is False
        failed = [a for a in result.assertions if not a.passed]
        assert [(a.path, a.matcher) for a in failed] == [("data.violations", "length")]
        assert failed[0].description == "\u2717 data.violations.length equals 1 (got 2)"
        assert any(a.path == "data.violations[0].number" for a in result.assertions)

    @pytest.mark.parametrize(
        ("items", "kind"),
        [
            ("x", "string"),
            ("none", "string"),
            (None, "null"),
            (1, "number"),
            ({}, "object"),
            (False, "boolean"),
        ],
    )
    def test_fail_when_actual_is_not_a_list(self, items, kind):
        result = evaluate_result(
            {"success": True, "data": {"items": items}},
            Expectation(success=True, data={"items": [{"id": 1}]}),
        )
        assert result.passed is False
        assert [(a.path, a.description) for a in result.assertions if not a.passed] == [
            ("data.items", f"data.items expected an array, received {kind}")
        ]

    @pytest.mark.parametrize("matcher", ["containsMatch", "every"])
    def test_nested_list_items(self, matcher):
        def check_nested(items):
            return evaluate_result(
                {"success": True, "data": {"groups": [{"items": items}]}},
                Expectation(success=True, data={"groups": {matcher: {"items": [{"id": 1}]}}}),
            ).passed

        for items in ["x", None, 1, {}, [{"id": 2}]]:
            assert check_nested(items) is False
        assert check_nested([{"id": 1}]) is True

    def test_item_match_and_explicit_text_length(self):
        expected = Expectation(success=True, data={"items": [{"id": 1}]})
        assert evaluate_result({"success": True, "data": {"items": [{"id": 1}]}}, expected).passed
        assert not evaluate_result(
            {"success": True, "data": {"items": [{"id": 2}]}}, expected
        ).passed
        assert evaluate_result(
            {"success": True, "data": {"items": "x"}},
            Expectation(success=True, data={"items": {"length": 1}}),
        ).passed

    def test_plain_lists_and_equals_matcher_compare_whole(self):
        assert self._check({"ids": [1, 2]}).passed is True
        assert self._check({"ids": [2, 1]}).passed is False
        literal = self._check({"violations": {"equals": [{"number": 203}, {"number": 207}]}})
        assert literal.passed is False

    def test_reject_malformed_matcher_inside_item(self):
        with pytest.raises(
            InvalidExpectationError,
            match=r"Invalid assertion at data\.violations\[0\]\.rule: 'contains' expects a string",
        ):
            self._check({"violations": [{"rule": {"contains": 1}}, {}]})


class TestStrictMatchers:
    """Mirrors packages/testing/src/types/matchers.test.ts."""

    ALICE = {
        "success": True,
        "data": {
            "user": {"name": "Alice", "tags": ["a"]},
            "count": 3,
            "settings": {"exists": True},
        },
    }

    def test_is_assertion_matcher_throws_on_mixed_keys(self):
        assert is_assertion_matcher({"exists": True}) is True
        assert is_assertion_matcher({"gte": 1, "lte": 5}) is True
        assert is_assertion_matcher({"equals": {"any": "value"}}) is True
        assert is_assertion_matcher({}) is False
        assert is_assertion_matcher(["exists"]) is False
        with pytest.raises(
            ValueError,
            match=r"Invalid assertion at data\.user: 'exists' is a matcher key but 'name' is not",
        ):
            is_assertion_matcher({"exists": True, "name": "Bob"}, "data.user")

    def test_deep_equal_does_not_treat_bool_as_int(self):
        assert (
            evaluate_result(
                {"success": True, "data": {"flag": 1}},
                Expectation(success=True, data={"flag": True}),
            ).passed
            is False
        )
        assert (
            evaluate_result(
                {"success": True, "data": {"flag": True}},
                Expectation(success=True, data={"flag": 1}),
            ).passed
            is False
        )

    def test_checks_error_suggestions_with_string_or_matcher(self):
        actual = {
            "success": False,
            "error": {
                "code": "NOT_FOUND",
                "message": "missing",
                "suggestion": "Use todo-list first",
            },
        }
        assert (
            evaluate_result(
                actual, Expectation(success=False, error={"suggestion": "todo-list"})
            ).passed
            is True
        )
        assert (
            evaluate_result(
                actual, Expectation(success=False, error={"suggestion": {"contains": "todo-get"}})
            ).passed
            is False
        )

    def test_find_expectation_problems_returns_empty_for_valid_expectations(self):
        assert (
            find_expectation_problems(
                Expectation(
                    success=True,
                    data={
                        "id": {"exists": True},
                        "n": {"between": [1, 2]},
                        "s": {"matches": "^a"},
                        "t": "x",
                    },
                )
            )
            == []
        )
        assert (
            find_expectation_problems(
                Expectation(success=False, error={"suggestion": {"contains": "todo-list"}})
            )
            == []
        )

    def test_rejects_mixed_matcher_and_field_keys_in_evaluate_result(self):
        with pytest.raises(InvalidExpectationError):
            evaluate_result(
                self.ALICE,
                Expectation(success=True, data={"user": {"exists": True, "name": "Bob"}}),
            )

    def test_rejects_typo_next_to_real_matcher(self):
        with pytest.raises(InvalidExpectationError, match="'matchs'"):
            evaluate_result(
                self.ALICE,
                Expectation(
                    success=True,
                    data={"user": {"name": {"contains": "Ali", "matchs": "^Z"}}},
                ),
            )

    def test_fails_lone_typo_instead_of_passing(self):
        result = evaluate_result(
            self.ALICE,
            Expectation(success=True, data={"user": {"name": {"matchs": "^A"}}}),
        )
        assert result.passed is False

    def test_equals_matcher_for_literal_objects_that_look_like_matchers(self):
        result = evaluate_result(
            self.ALICE,
            Expectation(
                success=True,
                data={"count": {"equals": 3}, "settings": {"equals": {"exists": True}}},
            ),
        )
        assert result.passed is True
        assert [a.path for a in result.assertions if a.matcher == "equals"] == [
            "success",
            "data.count",
            "data.settings",
        ]
        assert (
            evaluate_result(
                self.ALICE,
                Expectation(success=True, data={"count": {"equals": 4}}),
            ).passed
            is False
        )

    def test_rejects_wrong_matcher_value_types(self):
        with pytest.raises(InvalidExpectationError, match="'gte' expects a number"):
            evaluate_result(
                self.ALICE,
                Expectation(
                    success=True,
                    data={"count": {"gte": "2"}, "user": {"tags": {"length": -1}}},
                ),
            )

    def test_find_expectation_problems_lists_every_problem(self):
        problems = find_expectation_problems(
            Expectation(
                success=True,
                data={
                    "a": {"exists": "yes"},
                    "b": {"between": [5, 1]},
                    "c": {"matches": "["},
                    "d": {"contains": 3},
                    "e": {"nested": {"lte": "x"}},
                },
                error={"code": "X"},
            )
        )
        assert problems == [
            "Invalid assertion at data.a: 'exists' expects true or false",
            "Invalid assertion at data.b: 'between' expects [min, max] with min <= max",
            "Invalid assertion at data.c: 'matches' is not a valid regular expression",
            "Invalid assertion at data.d: 'contains' expects a string",
            "Invalid assertion at data.e.nested: 'lte' expects a number",
            "'error' assertions are only checked when 'success' is false",
        ]

    def test_find_expectation_problems_rejects_data_on_failure_and_bad_suggestion(self):
        assert find_expectation_problems(
            Expectation(success=False, data={"id": 1}, error={"suggestion": {"text": "x"}})
        ) == [
            "'data' assertions are only checked when 'success' is true",
            "'error.suggestion' must be a string or a matcher object",
        ]
        assert (
            "Invalid assertion at error.suggestion"
            in find_expectation_problems(
                Expectation(
                    success=False,
                    error={"suggestion": {"contains": "a", "other": 1}},
                )
            )[0]
        )

    def test_parse_scenario_rejects_malformed_data_matchers_at_parse_time(self):
        base = """
name: Strict data check
description: Reject bad data assertions at parse time
job: strict-data
steps:
  - command: demo-run
    expect:
      success: true
      data:
        {body}
"""
        for body, needle in (
            ("user: { exists: true, name: Bob }", "'exists' is a matcher key"),
            ("title: { contains: 3 }", "'contains' expects a string"),
            ("title: { matches: '[' }", "not a valid regular expression"),
            ("items: [{ rule: { contains: 1 } }]", "data.items[0].rule"),
        ):
            parsed = parse_scenario(base.format(body=body))
            assert parsed.success is False, body
            assert needle in parsed.error, parsed.error

        data_on_failure = parse_scenario(
            """
name: Bad failure
description: Data on failure
job: bad-failure
steps:
  - command: demo-run
    expect:
      success: false
      data:
        id: 1
"""
        )
        assert data_on_failure.success is False
        assert "'data' assertions are only checked when 'success' is true" in data_on_failure.error
