# Streaming

Profile: `streaming`. This page belongs to the `streaming` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. An implementation claims it when it can run a command as a stream of chunks.

A streamed command returns its result as a sequence of `StreamChunk`s instead of one
`CommandResult`: progress while it works, data items as they are ready, and one chunk that ends
the stream. Batch and pipeline, the other two lanes, are the core's; streaming is the one
execution lane an implementation may leave out.

Every rule here is normative. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119.

## Chunks

[`schema/stream.json`](./schema/stream.json) defines `StreamChunk`, and
[`wire/stream-chunks.json`](./wire/stream-chunks.json) holds one of each kind:

- A chunk is discriminated by `type`: `progress`, `data`, `complete` or `error`.
- The `index` of a `data` chunk starts at `0` and increases monotonically; `isLast` is `true` only
  on the final `data` chunk.
- A well-formed stream ends with exactly one `complete` chunk or one `error` chunk, and nothing
  follows it.

## S1. Executor delivery models and chunk sequence

An implementation that claims this profile **MAY** produce chunks eagerly/buffered or lazily
according to its runtime model:

- **Buffered async (`TypeScript`, `Python`):** `executeStream` / `execute_stream` returns an async
  generator that executes the command once on the first pull and then emits chunks from its result.
- **Lazy stream (`Rust`):** `execute_stream` returns a lazy `Stream`; nothing executes until the
  first chunk is polled, and dropping the stream cancels in-flight work.
- **Synchronous vector (`C++`):** `execute_stream` runs the command synchronously to completion and
  returns `std::vector<StreamChunk>`.

Whichever model an implementation uses, the emitted chunk sequence **MUST** obey these invariants:

1. **Array success (`data: [a, b, ...]`):** one `data` chunk per element (`index = 0..n-1`,
   `isLast = (index === n - 1)`), followed by one `complete` chunk with `totalChunks = n` and
   `totalDurationMs >= 0` (carrying `confidence`, `reasoning` and `metadata` from the result when
   present).
2. **Empty array success (`data: []`):** zero `data` chunks, followed by one `complete` chunk with
   `totalChunks = 0`.
3. **Non-array, `null`, or absent `data` success:** one `data` chunk (`index = 0`, `isLast = true`,
   `data` equal to the value or `null`), followed by one `complete` chunk with `totalChunks = 1`.
4. **Failed result with `error`:** one `error` chunk with `error = result.error`,
   `chunksBeforeError = 0` and `recoverable = Boolean(result.error.retryable)`.
5. **Failed result without `error`:** one `error` chunk with `error.code = "COMMAND_FAILED"`,
   `chunksBeforeError = 0` and `recoverable = false`.
6. **Output budgets (B7):** buffered `executeStream` **MUST** skip post-handler B5 output-budget
   enforcement ([output budgets, B7](./output-budgets.md#b7-batches-pipelines-and-streams)).

## S2. Deadlines

- **Invalid timeout:** an implementation whose timeout option accepts negative, `NaN`, or infinite
  values **MUST** reject them immediately without running the command, emitting one `error` chunk
  with `error.code = "VALIDATION_ERROR"`, `error.retryable = false`, `chunksBeforeError = 0` and
  `recoverable = false`. (Languages whose timeout type is unsigned integer, such as Rust's
  `Option<u64>`, enforce non-negativity at the type level.)
- **Stream timeout during execution:** when the stream's deadline expires while the command is
  running, the executor **MUST** signal cancellation to the command and emit one `error` chunk with
  `error.code = "STREAM_TIMEOUT"`, `error.retryable = true`, `error.recovery = { "kind": "external" }`,
  `chunksBeforeError = 0`, `recoverable = true`, and no `resumeFrom`.
- **Stream timeout between `data` chunks:** when the stream's deadline expires after emitting `k`
  `data` chunks, the executor **MUST** emit one `error` chunk with `error.code = "STREAM_TIMEOUT"`,
  `error.retryable = true`, `error.recovery = { "kind": "external" }`, `chunksBeforeError = k`,
  `recoverable = true`, and `resumeFrom = k`.
- **Command's own shorter timeout:** when the command's own `context.timeout` expires before the
  stream deadline, the command returns a `TIMEOUT` `CommandResult`, which the executor emits as an
  `error` chunk carrying that `TIMEOUT` error (`chunksBeforeError = 0`, `recoverable = true`).
- **Cooperative cancellation (synchronous runtimes):** in C++, handlers observe deadlines
  cooperatively via `context.cancellation`; a handler that returns after the deadline is reported
  as `STREAM_TIMEOUT`.

## S3. Caller cancellation

- **Pre-cancelled before start:** if the caller's signal is already aborted/cancelled before
  execution starts, the executor **MUST NOT** run the command and **MUST** emit one `error` chunk
  with `error.code = "STREAM_ABORTED"`, `error.retryable = true`, `chunksBeforeError = 0`,
  `recoverable = true`, and no `resumeFrom`.
- **Cancelled during execution:** if the caller's signal aborts while the command runs, the
  executor **MUST** emit one `error` chunk with `error.code = "STREAM_ABORTED"`,
  `error.retryable = true`, `chunksBeforeError = 0`, `recoverable = true`, and no `resumeFrom`.
- **Cancelled between `data` chunks:** if the caller's signal aborts after `k` `data` chunks have
  been emitted, the executor **MUST** emit one `error` chunk with `error.code = "STREAM_ABORTED"`,
  `error.retryable = true`, `chunksBeforeError = k`, `recoverable = true`, and `resumeFrom = k`.

## S4. Consuming a stream

- **`consumeStream`** (and each language's counterpart) dispatches `progress`, `data`, `complete`
  and `error` chunks to the supplied callbacks and returns the first terminal `complete` or `error`
  chunk.
- A stream that ends without a `complete` or `error` chunk **MUST** be treated as a synthetic
  `error` chunk with `error.code = "STREAM_ENDED_UNEXPECTEDLY"`, `error.retryable = true`,
  `error.recovery = { "kind": "external" }`, `recoverable = true`, and `chunksBeforeError` equal to
  the number of `data` chunks seen before the stream ended.
- **`collectStreamData`** ignores `progress` and `complete` chunks and returns the collected `data`
  payloads in order, including any `data` chunks emitted before an unterminated stream ends (it
  returns an empty list for an empty stream and does not fail with `STREAM_ENDED_UNEXPECTEDLY`). On
  an `error` chunk, TypeScript throws an `Error`, Python raises `RuntimeError`, C++ returns
  `Expected::unexpected(CommandError)`, and Rust's infallible
  `collect_stream_data(&[StreamChunk<T>]) -> Vec<T>` ignores `error` chunks (callers that need
  error handling use `consume_stream`).

## Surfaces

- **The HTTP `/stream` route.** A server with AFD's HTTP routes serves
  `POST /stream/<command>` as Server-Sent Events, one `StreamChunk` per event. TypeScript refuses
  `GET` for a mutation with 405 (`METHOD_NOT_ALLOWED`, [error codes](./error-codes.md#http-layer)). The
  route runs the same confirmation, approval, scope and validation checks as a command's own
  tool ([confirmations](./confirmations.md), [authorization, M6](./authorization.md#m6-scopes)).
- **A pipeline step.** A step that asks for `stream` is refused with `UNSUPPORTED_OPTION` by an
  engine that does not stream it ([error codes](./error-codes.md#batch-and-pipeline)).

## Error codes

`STREAM_ABORTED`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY` and
`COMMAND_FAILED` ([error codes, streaming](./error-codes.md#streaming-profile-streaming)).

## Conformance

- The chunk fixtures in [`wire/stream-chunks.json`](./wire/stream-chunks.json) validate against
  [`schema/stream.json`](./schema/stream.json) in each language that claims the profile.
- [`vectors/streaming.json`](./vectors/streaming.json) pins rules S1 to S4 (executor chunk
  sequences, deadlines, cancellation, `consumeStream` and `collectStreamData`) across TypeScript,
  Python, Rust and C++.
- The `streamCases` of [`protocol-conformance.json`](./protocol-conformance.json), which the
  registry assigns to this profile, run the HTTP `/stream` route on the backends that serve it.

## Implementation status

| | TypeScript | Python | Rust | C++ |
| --- | --- | --- | --- | --- |
| Executor | Buffered `AsyncGenerator` | Buffered `AsyncGenerator` ([#1535](https://github.com/lushly-dev/afd/issues/1535)) | Lazy `Stream` ([#1601](https://github.com/lushly-dev/afd/issues/1601)) | Synchronous `std::vector` |
| `vectors/streaming.json` | `packages/core/src/streaming-vectors.test.ts` | `python/tests/test_streaming_vectors.py` | `packages/rust/tests/streaming_vectors.rs` | `packages/cpp/tests/streaming_vectors_test.cpp` |
| `streamCases` run on the todo backend | Yes (HTTP SSE `/stream`: a plain stream, `_meta` context and declared field, `Afd-Confirm`) | Not exposed on the stdio todo backend | Not exposed on the stdio todo backend | Not exposed on the stdio todo backend |

The [language parity matrix](../docs/language-parity.md#batch-pipeline-and-stream) holds the
evidence for each row.
