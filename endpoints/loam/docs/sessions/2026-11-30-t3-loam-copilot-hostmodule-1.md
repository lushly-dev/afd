# Streamed model key-echo guard (#3440)

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3519](https://github.com/lushly-dev/afd/pull/3519)

Implemented the owner-approved fail-closed `ModelStreamGuard` (`MODEL_STREAM_REFUSED` with FIFO
frame-queue hold-back) across both the desktop Rust host (`model_stream_guard.rs`, `models.rs`)
and the hosted TypeScript server (`copilot-stream-guard.ts`, `copilot-module.ts`), closing
[#3440](https://github.com/lushly-dev/afd/issues/3440).

Both hosts now hold raw SSE frames until cleared across raw wire, raw JSON-unescaped wire, decoded
SSE comments, parsed JSON string leaves/keys (failing closed on unparseable/lone-surrogate/non-finite
`data:` JSON and >64 nesting depth), per-channel and consumer-aligned decoded deltas (`anth:all:*`,
`oai:pos0:*`, `last_tool_idx`, generic `delta`, with incremental `\uXXXX` unescaping on double-encoded
tool JSON), and `all_deltas`, using a linear-time KMP matcher (`O(N)` time, `O(1)` matcher state per
channel) with an incremental `1 MiB` hold-back cap, `4,096` queued-frame cap, and `1,024` tracked
channel/sealed-ID cap (`MODEL_STREAM_LIMIT`). Terminal completion markers (`[DONE]`, `message_stop`)
stay held until guarded EOF. Any match drops all held frames, cancels upstream, and aborts fail-closed
with `MODEL_STREAM_REFUSED` (zero prefix leakage). Keyless `openai-compatible` providers pass through
verbatim.

Amended `endpoints/loam/docs/phases/5-copilot/spec.md` (sections 4.2, 10.2.3 step 6, 14, and T35)
and added the 50-case shared cross-language fixture
`endpoints/loam/packages/manifest/test/fixtures/model-stream-redaction-cases.json`, executed by both
`host/src/copilot-stream-guard.test.ts` and `desktop/src-tauri/src/models_tests.rs`.
