"""Python-specific tests for step ``meta``, ``expect.metadata``, and step references in ``expect``
and ``follow`` (#3398).

Language-neutral matcher, parser rejection, and multi-step execution cases live in
``spec/scenarios.json`` (loaded by ``tests/test_scenario_vectors.py``). This file pins Python
handler-signature compatibility, mutation isolation, unsupported transport config,
``validate_scenario``, error classifications, and a keyed repeat against a live ``create_server``.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest
from pydantic import BaseModel

from afd import AFD_IDEMPOTENCY_KEY_META_KEY, CommandResult, ExposeOptions, success
from afd.core.commands import CommandContext
from afd.server import IdempotencyOptions, create_server
from afd.testing.scenarios import (
    Expectation,
    FollowExpectation,
    InProcessExecutor,
    InProcessExecutorConfig,
    ParseError,
    ParseSuccess,
    Scenario,
    Step,
    parse_scenario,
    validate_scenario,
)

KEY = AFD_IDEMPOTENCY_KEY_META_KEY
HEADER = "name: Meta\ndescription: Step meta\njob: step-meta\n"


def _scenario_of(steps: list[Step]) -> Scenario:
    return Scenario(name="Meta", description="Step meta", job="step-meta", steps=steps)


class TestParseWordingAndReferences:
    def test_error_messages_match_typescript_wording(self) -> None:
        err = parse_scenario(
            f"{HEADER}steps:\n  - command: a-b\n    meta: null\n    expect: {{ success: true }}\n"
        )
        assert isinstance(err, ParseError)
        assert "Step 1 'meta' must be an object" in err.error

        meta_err = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: a-b\n"
            f"    expect:\n"
            f"      success: true\n"
            f"      metadata: {{ replay: {{ exists: true, x: 1 }} }}\n"
        )
        assert isinstance(meta_err, ParseError)
        assert "Invalid assertion at metadata.replay" in meta_err.error

    def test_accepts_step_references_in_typed_matchers_and_confidence(self) -> None:
        parsed = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: seed\n"
            f"    expect: {{ success: true }}\n"
            f"  - command: check\n"
            f"    expect:\n"
            f"      success: true\n"
            f'      confidence: "${{{{ steps[0].data.minConf }}}}"\n'
            f"      data:\n"
            f'        id: "${{{{ steps[0].data.id }}}}"\n'
            f'        count: {{ gte: "${{{{ steps[0].data.min }}}}" }}\n'
            f'        score: {{ between: [0, "${{{{ steps[0].data.max }}}}"] }}\n'
            f"      metadata:\n"
            f'        idempotentReplay: "${{{{ steps[0].data.flag }}}}"\n'
        )
        assert isinstance(parsed, ParseSuccess), parsed


class TestPythonHandlerAndExecutorSemantics:
    @pytest.mark.asyncio
    async def test_direct_context_only_handler_receives_idempotency_key(self) -> None:
        seen_keys: list[str | None] = []

        async def handler(
            _command: str,
            _input: dict[str, Any] | None,
            context: CommandContext | None = None,
        ) -> dict[str, Any]:
            seen_keys.append(context.idempotency_key if context else None)
            return {"success": True, "data": {}}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of(
                [
                    Step(
                        command="todo-create",
                        meta={KEY: "k-direct"},
                        expect=Expectation(success=True),
                    ),
                    Step(command="todo-list", expect=Expectation(success=True)),
                ]
            )
        )
        assert result.outcome == "pass"
        assert seen_keys == ["k-direct", None]

    @pytest.mark.asyncio
    async def test_two_arg_handler_with_second_param_named_meta_is_not_broken(self) -> None:
        seen_inputs: list[Any] = []

        async def handler(_command: str, meta: dict[str, Any] | None) -> dict[str, Any]:
            seen_inputs.append(meta)
            return {"success": True, "data": {}}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of(
                [
                    Step(
                        command="ping",
                        input={"x": 1},
                        expect=Expectation(success=True),
                    ),
                ]
            )
        )
        assert result.outcome == "pass", result.step_results[0].error
        assert seen_inputs == [{"x": 1}]

    @pytest.mark.asyncio
    async def test_optional_meta_default_is_preserved_when_step_omits_meta(self) -> None:
        sentinel: dict[str, Any] = {"default": True}
        seen_meta: list[Any] = []

        async def handler(
            _command: str,
            _input: dict[str, Any] | None,
            context: CommandContext | None = None,
            meta: dict[str, Any] | None = sentinel,
        ) -> dict[str, Any]:
            del context
            seen_meta.append(meta)
            return {"success": True, "data": {}}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of(
                [
                    Step(command="first", expect=Expectation(success=True)),
                    Step(command="second", meta={KEY: "k1"}, expect=Expectation(success=True)),
                ]
            )
        )
        assert result.outcome == "pass"
        assert seen_meta[0] is sentinel
        assert seen_meta[1] == {KEY: "k1"}

    @pytest.mark.asyncio
    async def test_copies_meta_per_call_preventing_handler_mutation(self) -> None:
        seen: list[Any] = []

        async def handler(
            _command: str,
            _input: dict[str, Any] | None,
            _context: CommandContext | None = None,
            meta: dict[str, Any] | None = None,
        ) -> dict[str, Any]:
            seen.append(copy.deepcopy(meta))
            if meta is not None:
                meta[KEY] = "changed"
            return {"success": True, "data": {}}

        step = Step(command="todo-create", meta={KEY: "k1"}, expect=Expectation(success=True))
        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of([step, step])
        )
        assert result.outcome == "pass"
        assert seen == [{KEY: "k1"}, {KEY: "k1"}]
        assert step.meta == {KEY: "k1"}

    @pytest.mark.asyncio
    async def test_unsupported_transport_refuses_meta_before_dispatch(self) -> None:
        ran = False

        async def handler(_command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            nonlocal ran
            ran = True
            return {"success": True, "data": {}}

        result = await InProcessExecutor(
            InProcessExecutorConfig(handler=handler, supports_meta=False)
        ).execute(
            _scenario_of(
                [
                    Step(command="ping", expect=Expectation(success=True)),
                    Step(
                        command="todo-create",
                        meta={KEY: "k1"},
                        expect=Expectation(success=True),
                    ),
                ]
            )
        )
        assert not ran
        assert result.outcome == "error"
        assert result.error is not None
        assert result.error.type == "unsupported"
        assert "Step 2 declares 'meta', which this transport cannot send" in result.error.message
        assert all(step.outcome == "skip" for step in result.step_results)

    @pytest.mark.asyncio
    async def test_unsupported_transport_refuses_actor_and_scope_before_dispatch(self) -> None:
        for step in (
            Step(command="ping", actor="human", expect=Expectation(success=True)),
            Step(command="ping", scope="ws-1", expect=Expectation(success=True)),
        ):
            ran = False

            async def handler(_command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
                nonlocal ran
                ran = True
                return {"success": True, "data": {}}

            result = await InProcessExecutor(
                InProcessExecutorConfig(handler=handler, supports_actor_and_clock=False)
            ).execute(_scenario_of([step]))
            assert not ran
            assert result.outcome == "error"
            assert result.error is not None
            assert result.error.type == "unsupported"

    @pytest.mark.asyncio
    async def test_expect_confidence_reference_fails_when_below_threshold(self) -> None:
        parsed = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: seed\n"
            f"    expect: {{ success: true }}\n"
            f"  - command: check\n"
            f"    expect:\n"
            f"      success: true\n"
            f'      confidence: "${{{{ steps[0].data.minConf }}}}"\n'
        )
        assert isinstance(parsed, ParseSuccess), parsed

        async def handler(command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            if command == "seed":
                return {"success": True, "data": {"minConf": 0.9}}
            return {"success": True, "data": {}, "confidence": 0.1}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        assert result.outcome == "partial"
        assert result.step_results[1].outcome == "fail"
        assert any(
            a.path == "confidence" and not a.passed for a in result.step_results[1].assertions
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("field_yaml", "expected_msg"),
        [
            ('metadata: "${{ steps[0].data.unset }}"', "'metadata' must be an object"),
            ('data: "${{ steps[0].data.unset }}"', "'data' must be an object"),
            (
                'confidence: "${{ steps[0].data.unset }}"',
                "'confidence' must be a number between 0 and 1",
            ),
        ],
    )
    async def test_whole_block_expect_reference_resolving_to_null_is_parse_error(
        self, field_yaml: str, expected_msg: str
    ) -> None:
        parsed = parse_scenario(
            f"{HEADER}steps:\n"
            f"  - command: seed\n"
            f"    expect: {{ success: true }}\n"
            f"  - command: check\n"
            f"    expect:\n"
            f"      success: true\n"
            f"      {field_yaml}\n"
        )
        assert isinstance(parsed, ParseSuccess), parsed

        async def handler(command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            if command == "seed":
                return {"success": True, "data": {"unset": None}}
            return {"success": True, "data": {}, "metadata": {}, "confidence": 0.5}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        step = result.step_results[1]
        assert step.outcome == "error"
        assert step.error is not None
        assert step.error.type == "parse_error"
        assert expected_msg in step.error.message

    @pytest.mark.asyncio
    async def test_unresolved_reference_in_expect_reports_reference_error_before_dispatch(
        self,
    ) -> None:
        dispatched: list[str] = []

        async def handler(command: str, _input: dict[str, Any] | None) -> dict[str, Any]:
            dispatched.append(command)
            return {"success": True, "data": {"id": "t1"}}

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            _scenario_of(
                [
                    Step(command="first", expect=Expectation(success=True)),
                    Step(
                        command="second",
                        expect=Expectation(
                            success=True, data={"id": "${{ steps[0].data.missing }}"}
                        ),
                    ),
                ]
            )
        )
        assert result.outcome != "pass"
        step = result.step_results[1]
        assert step.outcome == "error"
        assert step.error is not None
        assert step.error.type == "reference_error"
        assert dispatched == ["first"]

    @pytest.mark.asyncio
    async def test_keyed_repeat_against_real_server_idempotency_store(self) -> None:
        class CreateInput(BaseModel):
            title: str

        server = create_server("items", idempotency=IdempotencyOptions())
        created: list[dict[str, Any]] = []

        @server.command(
            name="item-create",
            description="Create an item",
            input_schema=CreateInput,
            mutation=True,
            idempotency="keyed",
            expose=ExposeOptions(mcp=True),
        )
        async def item_create(input: CreateInput) -> CommandResult[dict[str, Any]]:
            item = {"id": f"item-{len(created) + 1}", "title": input.title}
            created.append(item)
            return success(item)

        @server.command(
            name="item-list",
            description="List items",
            expose=ExposeOptions(mcp=True),
        )
        async def item_list(_input: Any) -> CommandResult[dict[str, Any]]:
            return success({"total": len(created), "items": list(created)})

        yaml_text = f"""
name: Send a keyed call again safely
description: Repeat a keyed call and verify metadata.idempotentReplay
job: keyed-repeat
steps:
  - command: item-create
    input: {{ title: Thin the carrots }}
    meta: {{ {KEY}: thin-the-carrots-1 }}
    expect:
      success: true
      data: {{ title: Thin the carrots }}
      metadata: {{ idempotentReplay: {{ notExists: true }} }}
  - command: item-create
    input: {{ title: Thin the carrots }}
    meta: {{ {KEY}: thin-the-carrots-1 }}
    expect:
      success: true
      data: {{ id: "${{{{ steps[0].data.id }}}}" }}
      metadata: {{ idempotentReplay: true }}
  - command: item-list
    expect:
      success: true
      data: {{ total: 1 }}
"""
        parsed = parse_scenario(yaml_text)
        assert isinstance(parsed, ParseSuccess), parsed

        async def handler(
            command: str, input_data: dict[str, Any] | None, context: CommandContext | None = None
        ):
            return await server.execute(command, input_data or {}, context)

        result = await InProcessExecutor(InProcessExecutorConfig(handler=handler)).execute(
            parsed.scenario
        )
        assert result.outcome == "pass", [
            (s.step_id, s.outcome, s.error.message if s.error else None)
            for s in result.step_results
        ]
        assert len(created) == 1

    def test_validate_scenario_checks_meta_metadata_and_forward_references(self) -> None:
        invalid = validate_scenario(
            _scenario_of(
                [
                    Step(
                        command="todo-create",
                        meta="k1",  # type: ignore[arg-type]
                        expect=Expectation(success=True),
                    )
                ]
            )
        )
        assert not invalid.valid
        assert "Step 1: 'meta' must be an object" in invalid.errors

        valid = validate_scenario(
            _scenario_of(
                [Step(command="todo-create", meta={KEY: "k1"}, expect=Expectation(success=True))]
            )
        )
        assert valid.valid

        forward_meta = validate_scenario(
            _scenario_of(
                [
                    Step(
                        command="todo-create",
                        meta={KEY: "${{ steps[1].data.key }}"},
                        expect=Expectation(success=True),
                    ),
                    Step(command="todo-list", expect=Expectation(success=True)),
                ]
            )
        )
        assert not forward_meta.valid
        assert (
            "Step 1: Invalid reference to step 1 (can only reference earlier steps)"
            in forward_meta.errors
        )

        forward_expect = validate_scenario(
            _scenario_of(
                [
                    Step(
                        command="todo-create",
                        expect=Expectation(success=True, data={"id": "${{ steps[1].data.id }}"}),
                        follow=FollowExpectation(
                            expect=Expectation(success=True, data={"x": "${{ steps[1].data.x }}"})
                        ),
                    ),
                    Step(command="todo-list", expect=Expectation(success=True)),
                ]
            )
        )
        assert not forward_expect.valid
        assert (
            "Step 1: Invalid reference to step 1 (can only reference earlier steps)"
            in forward_expect.errors
        )
