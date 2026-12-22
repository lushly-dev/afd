# Read a Responses stream as the runtime joins it

- Date: 2026-12-22
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/openai-stream-text-parity` ([#5547](https://github.com/lushly-dev/afd/issues/5547), part of
  [#5447](https://github.com/lushly-dev/afd/issues/5447), which stays open)

For a specialist on kind `openai`, the kernel records what the model answered and refuses a next request that does not
repeat it. It joined some valid streams differently from TanStack's adapter, so it could refuse a valid request.

- **Kernel** (`kernel/src/copilot/responses-stream.ts`): the text now follows the adapter's own rules: deltas and added
  parts as they stream, finished parts while nothing has streamed, then the finished response's messages in output order.
  A call or reasoning item that only `response.completed` finishes is recorded from there, as are message ids and
  phases. The kernel still reads the provider's bytes itself and takes nothing from the worker.
- **Message boundaries** (`host-delegation-responses.ts`): a replayed message must carry its own part of the text, as
  the adapter cuts it. Before, only the joined text was compared, so a worker could move text between message ids.
- **Whole events** (`kernel/src/copilot/sse-events.ts`): the ledger and the usage reader join an event's `data:` lines.
  The usage reader had the same gap: a split event's tokens went uncounted, which mattered once such a round is accepted.
  An event that has not ended is estimated from its bytes, and one the stream's end leaves open is still counted.
- **Stream guards** (`copilot-stream-responses.ts`, `model_stream_guard/responses.rs`): both also scan the finished
  response's message texts, joined in output order, on a channel of their own. One shared fixture case covers it.
- **Test:** `responses-stream.test.ts` runs the real specialist runtime over OpenAI's adapter on invented streams, and
  checks the request it sends next. Forged and reordered text is still refused.

**What was not a gap:** text that streams only as deltas, in any order, with each event on one `data:` line was already
accepted, so nothing here belonged in [#5541](https://github.com/lushly-dev/afd/pull/5541). A stream in output order
could still be refused when an added part carried text or an event was split.

**Left for #5447:** the live proof, hosted and desktop. Everything here ran offline.
