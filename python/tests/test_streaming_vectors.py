"""Specification-authored streaming profile vectors (spec/streaming.md, spec/vectors/streaming.json)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest

from afd.core.command_execution import StreamExecutorOptions, execute_stream
from afd.core.commands import CommandContext
from afd.core.errors import CommandError
from afd.core.result import CommandResult
from afd.core.streaming import (
    CompleteChunk,
    DataChunk,
    ErrorChunk,
    StreamCallbacks,
    StreamChunk,
    collect_stream_data,
    consume_stream,
    create_complete_chunk,
    create_data_chunk,
    create_error_chunk,
    create_progress_chunk,
)
from afd.core.wire import to_wire

ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((ROOT / "spec" / "vectors" / "streaming.json").read_text(encoding="utf-8"))


def _to_chunk(raw: dict[str, Any]) -> StreamChunk:
    kind = raw["type"]
    if kind == "progress":
        return create_progress_chunk(raw["progress"], message=raw.get("message"))
    if kind == "data":
        return create_data_chunk(raw["data"], raw["index"], raw["isLast"])
    if kind == "complete":
        return create_complete_chunk(raw["totalChunks"], raw["totalDurationMs"])
    if kind == "error":
        return create_error_chunk(
            CommandError(**raw["error"]),
            raw["chunksBeforeError"],
            raw["recoverable"],
        )
    raise ValueError(f"Unknown chunk type: {kind}")


async def _yield_all(chunks: list[StreamChunk]) -> AsyncIterator[StreamChunk]:
    for chunk in chunks:
        yield chunk


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["executor"], ids=lambda c: c["id"])
async def test_streaming_executor_vector(case: dict[str, Any]):
    signal = asyncio.Event()
    if case.get("preCancelled"):
        signal.set()

    called = False
    behavior = case["behavior"]

    async def executor(name: str, inp: Any, ctx: Any) -> CommandResult[Any]:
        nonlocal called
        called = True
        if case.get("delayMs"):
            await asyncio.sleep(case["delayMs"] / 1000.0)
        if case.get("cancelDuringExecution"):
            signal.set()
        if behavior["kind"] == "success":
            return CommandResult(success=True, data=behavior["data"])
        if behavior["kind"] == "failure":
            return CommandResult(success=False, error=CommandError(**behavior["error"]))
        return CommandResult(success=False)

    opts = StreamExecutorOptions(timeout=case["timeoutMs"]) if "timeoutMs" in case else None
    chunks: list[StreamChunk] = []
    async for chunk in execute_stream(
        "item-stream",
        {},
        executor,
        CommandContext(signal=signal),
        opts,
    ):
        chunks.append(chunk)

    expected = case["expect"]
    assert called is expected["commandCalled"]
    assert len(chunks) == len(expected["chunks"])

    for actual, exp in zip(chunks, expected["chunks"], strict=True):
        assert actual.type == exp["type"]
        if isinstance(actual, DataChunk):
            assert actual.data == exp["data"]
            assert actual.index == exp["index"]
            assert actual.is_last is exp["isLast"]
        elif isinstance(actual, CompleteChunk):
            assert actual.total_chunks == exp["totalChunks"]
            assert actual.total_duration_ms >= 0
        elif isinstance(actual, ErrorChunk):
            assert actual.error.code == exp["errorCode"]
            assert actual.chunks_before_error == exp["chunksBeforeError"]
            assert actual.recoverable is exp["recoverable"]
            if "retryable" in exp:
                assert actual.error.retryable is exp["retryable"]
            if "recovery" in exp:
                wire_err = to_wire(actual.error)
                assert wire_err.get("recovery") == exp["recovery"]
            if "hasResumeFrom" in exp:
                assert (actual.resume_from is not None) is exp["hasResumeFrom"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", VECTORS["consumer"], ids=lambda c: c["id"])
async def test_streaming_consumer_vector(case: dict[str, Any]):
    chunks = [_to_chunk(item) for item in case["chunks"]]
    data_count = 0
    progress_count = 0

    def on_data(_chunk: DataChunk) -> None:
        nonlocal data_count
        data_count += 1

    def on_progress(_chunk: Any) -> None:
        nonlocal progress_count
        progress_count += 1

    terminal = await consume_stream(
        _yield_all(chunks),
        StreamCallbacks(on_data=on_data, on_progress=on_progress),
    )

    exp = case["expectConsume"]
    assert terminal.type == exp["type"]
    assert data_count == exp["dataCount"]
    assert progress_count == exp["progressCount"]
    if isinstance(terminal, CompleteChunk):
        assert terminal.total_chunks == exp["totalChunks"]
    else:
        assert isinstance(terminal, ErrorChunk)
        assert terminal.error.code == exp["errorCode"]
        assert terminal.chunks_before_error == exp["chunksBeforeError"]
        assert terminal.recoverable is exp["recoverable"]
        if "retryable" in exp:
            assert terminal.error.retryable is exp["retryable"]
        if "recovery" in exp:
            assert to_wire(terminal.error).get("recovery") == exp["recovery"]

    if "expectCollect" in case:
        assert await collect_stream_data(_yield_all(chunks)) == case["expectCollect"]
