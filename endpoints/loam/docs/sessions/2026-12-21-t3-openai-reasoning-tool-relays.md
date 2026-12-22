# Send OpenAI's own models over the Responses API

- Date: 2026-12-21
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/openai-reasoning-tool-relays` (part of
  [#5447](https://github.com/lushly-dev/afd/issues/5447); it does not close it)

OpenAI's reasoning models refuse function tools on Chat Completions, so a copilot turn with tools
failed. `kind = "openai"` now uses `https://api.openai.com/v1/responses` end to end.
`openai-compatible` keeps Chat Completions, and `anthropic` is unchanged.

- **Sandbox** (`copilot/src/adapter-openai.ts`): TanStack's Responses adapter. A round's reasoning
  goes back encrypted beside the tool results it asked for.
- **Relays** (`host/src/copilot-body.ts`, `desktop/src-tauri/src/models.rs`): a key-for-key
  allow-list for the Responses body, in [the specification](../phases/5-copilot/spec.md), 4.2. The
  relay sets `store: false` and `max_output_tokens`. A caller's `reasoning` is still refused.
- **Stream guards** (`copilot-stream-guard.ts`, `model_stream_guard/responses.rs`): channels for
  the Responses events, so a key split across parallel output items is caught, and the last event
  is held until the stream ends. The local redesign below replaces their special cases with a grammar.
- **Kernel** (`kernel/src/copilot`): the model port reads the Responses usage, and the grading
  pick, the unit composer and the specialist's exchange check read its body and stream. Both relays
  sit behind that port, so `openai` would not work without it.
- **Shared fixtures:** the `openai` cases of `copilot-body-contract-cases.json` are Responses
  bodies, and the first is the request the real adapter makes after a tool round.
  `model-stream-redaction-cases.json` has the Responses events.

**Known difference:** a reply that reaches its output cap ends as a `RUN_ERROR` (`incomplete`), where
Chat Completions ended it with finish reason `length`.

**Known bound:** the first events of a Responses stream repeat the request's instructions and
tools, and they count toward the guard's 1 MiB hold, so a request carrying about half that much
would end as `MODEL_STREAM_LIMIT`. Loam's requests are far smaller; the live proof should confirm
what the events repeat.

**The Responses event grammar, local and not yet published:** focused re-checks of `a846272` kept finding keys split
where the runtime joined text the guards did not: across two responses in one stream, through a later response's
finished part, through arguments for an item the stream never opened, and through a finished reasoning part the runtime
skips. Factory Manager chose a redesign over more narrow cases. Both guards now accept only a stream that follows one
grammar (spec 4.2, "The Responses event grammar"): one response a request, items and parts opened before use and named
consistently, finished text equal to what streamed or taken where the runtime takes it, and known events only. They
refuse whatever does not fit. The grammar is `copilot-stream-responses.ts` and `model_stream_guard/responses.rs`.
The shared fixture's key-split cases (19) follow the grammar and pass with another key, so they are refused for the key.
Its grammar cases (33), eight of them named as splits, are refused for their shape whatever the key: the repeated
response, the unopened item, the skipped reasoning part, the reused call id and the piece past the
panel's cut.

A second round, which Factory Manager approved after both reviewers found the same two gaps, added three rules. A call's
`call_id` is new in the response, since TanStack joins two calls' arguments by it. An item's own channel has a namespace
of its own (`resp:item:`), since an item named `all` shared the joined arguments channel. Every fed piece is at most
65,536 UTF-16 units, as are the message texts `response.completed` feeds at once, and ids, call ids and tool names are
at most 512 bytes, since the panel keeps only that much of an event's text and its cut can join what the guard saw
apart. An incomplete response may name only items its stream opened, since TanStack reports a web search call it names
as a tool call. The round-1 grammar accepted each new case, and in the reused call id, the item named `all` and the
cut piece, TanStack's adapter and the panel's cut joined the key. TanStack's tool-call map is per request, and
`chat()` clears its tool calls after each tool phase; text a run joins across its requests is #5545.

The reviews of that round found one more reader of the stream: the kernel's specialist ledger joins only text deltas,
falls back to finished messages in the order the items finish (not by `output_index`), and parses each `data:` line
alone, so it may join text the guard sees apart. Chief placed it outside the guard's boundary, since it compares and
refuses rather than shows, and the spec now says so; making its reading match is #5547. A recheck also found that
TanStack joins the finished message texts on `response.completed` in output order before it checks whether text has
streamed, and drops that join when it has. Chief chose to state it as not covered rather than scan it now: the spec
promises only the joins the runtime emits, stores or sends on, as checked against `@tanstack/ai-openai` 1.1.1,
`@tanstack/ai` 1.4.0 and `@tanstack/openai-base` 1.0.4, and scanning that order is #5547 too. The shared fixture also pins Unicode boundaries, where UTF-16 units, bytes and
characters differ. Publishing waits for Factory Manager's decision.

**Left for #5447:** proof against OpenAI's live endpoint, hosted and desktop. Everything here ran
offline on invented responses. That OpenAI refuses `include` for a model that does not reason is from its documentation as
remembered, and which models reason follows TanStack's table, which gives `gpt-6.1-terra` and `gpt-6.1-terra-pro`, the
deep-research and audio models and `gpt-5-chat-latest` and `gpt-5.1-chat-latest` none; the live proof should confirm both.

STATUS.md is not edited here: [#5530](https://github.com/lushly-dev/afd/pull/5530) holds it.
