# Guard what a copilot run joins across its requests

- Date: 2026-12-22
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/guard-whole-run-stream-assembly` ([#5545](https://github.com/lushly-dev/afd/issues/5545))

The relays' key guard read each model stream alone, but a run's reply joins several, the runtime joins a call's
arguments its own way, and the panel's length limit cut the middle out of a long piece. A provider that quoted the key
in pieces could put it back together in the panel or the stored reply.

- **Text across requests** (every kind): each relay starts a request's guard from the assistant text already in the
  body it forwards. It keeps no state between requests.
- **What the runtime reads** (Anthropic): it passes over some text, such as an event with no name. Such text between
  two halves of a key hid them from the guard, so both guards now also follow only what the runtime takes.
- **Calls** (Anthropic and Chat Completions): both guards place each call as TanStack's adapters do, and also match
  arguments joined by call and by id. One missing `index` was enough to call a command with the key.
- **Values of the wrong type**, such as arguments in a list, are refused: the runtime joins them as text.
- **The panel's length limit** (`kernel/src/copilot/host.ts`): a long `delta` goes to the panel as several events, and
  an event whose id is too long is dropped. Long text is now drawn whole; the stored reply keeps its 65,536 limit.
- **Tests:** `model-run-cases.json` holds the cases both languages run. `copilot-run-stream.test.ts` runs a whole turn
  through the real runtime, on both relays; it is in `web/test/hosted/`, since it imports the hosted server, and what
  it reads outside that lane is now among the lane's inputs in `architecture.json`. On the guard before this change, 43 of the 68 shared cases gave the wrong
  answer. The other 25 are controls: normal streams that must still pass, and shapes already refused.

**A call id used again by a later request:** opening a call with it joins nothing, and a test keeps it so. A Chat
Completions call that *changes* to such an id after it is announced does join the earlier call. The security review
found this, and both guards now refuse it.

**From review:** three independent reviews of the first version found the Anthropic gaps, the wrong types, the changed
id and unbounded call ids in memory. A re-check of the fixes found one more: the hosted relay, the page and the runtime
each drop a leading byte order mark, so an answer that starts with three hid its first event from the guard. Both guards
now refuse a second mark.

**Fuzz:** 133,006 random streams went through the real adapters before the byte-order-mark fix: 8,534 joined the key,
and none passed the guard. The Rust guard gave the same answer as the hosted one on 18,000 of them. After that fix, a
second fuzz sent 121,199 streams as raw server-sent events, with odd line ends, marks and chunk cuts: 3,537 joined the
key, and none passed. The guard from before the fix let 3 of 38,408 through.

**File size:** the Rust guard passed 1,500 lines, so its key matcher and escape decoder moved to
`model_stream_guard/matcher.rs`, unchanged.

**Not done here:** no live provider was called, and [#5447](https://github.com/lushly-dev/afd/issues/5447) is
untouched. The desktop side of the end-to-end test stands in for the Rust host; Rust's own tests cover its guard and
its request path.
