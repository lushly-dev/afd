# Follow-up #4181: 5.1 labels on the desktop's inbound results

What the owner decided in [#3580](https://github.com/lushly-dev/afd/issues/3580), built in
[phase 6's 10.8](../phases/6-hosts/spec.md#108-inbound-mcp-and-the-cli-d130-d136-proposed-2026-11-16) and noted in
[phase 5's 5.1](../phases/5-copilot/spec.md#51-labels-per-part) ([#4181](https://github.com/lushly-dev/afd/issues/4181)):

- Every `tools/call` result of the desktop's inbound endpoint carries `dev.loam/labels`, `{ mode, sources }`, beside
  its `data`: `whole` says all of it is content from `sources`; otherwise only the parts labelled `"trust": "content"`
  are.
- The labels are the copilot gate's own. The kernel's `CallOptions` takes `onLabels`; the kernel puts it on the call's
  context, and the copilot's taint middleware, for a top-level call with no copilot trace, tells it the labels it would
  have given a copilot call: 5.1's table, a mounted catalog's words and what the answering app holds (T20).
- The work sits in the kernel's TypeScript, so it was built and tested on a machine without GTK. The Rust host passes
  the answer through unchanged.

An independent review (GPT-6.2 Astra, `high`) asked for a revision, with four blockers, all fixed: a command the kernel
told nothing of now answers as content whole from `unlabelled`, not `trusted`; an outside agent's call now gathers its
nested calls' sources, as a traced call does, so an app returning another app's labelled text is content whole; a
meta-tool holding any content is content whole, since a pipe can carry a labelled part's text into a later step; and a
command's answer holds only `success`, `data` and `error`, what the labels cover. Its improvement is applied too: the
kernel sets the sink only on a top-level agent call with no calling app. A focused re-check (the same model) found two
more, both fixed: a command that throws now stays content whole, since its `unlabelled` entry is made as it starts;
and each command's result is cut to `success`, `data` and `error` inside the proxy, so a meta-tool's executor copies
no other key, a `toJSON` included. Its timing improvement is applied: nested sources are read after the call's own. A third check (the same model) found a call
told its labels and then failing would keep them: a command's labels now replace its `unlabelled` entry only once the
call has returned. Its other finding, a native value whose `toJSON` writes a different form than the walk read, is
recorded as 10.8's trusted case, since a native app is trusted code and the copilot's path serializes the same way.

What it does not do: taint still marks only a copilot session. A stored outcome read back inbound is content whole from
`confirmation`, since the labels its run kept belong to a copilot session.

Verified 2026-12-05 on Linux: the kernel's suite (2,256 tests), its types, and `budget.mjs`. The owner approved two
ceiling raises under D161 ([phase 6's 14.6](../phases/6-hosts/spec.md#146-amended-2026-12-05-labels-on-inbound-results-4181)):
the desktop's `inbound` chunk from 44,700 to 45,200 (measured 45,038; `main` 44,485), and `late-copilot` from 131,800 to
132,200 (measured 132,050; `main` 131,588). First paint and the kernel alone stay under their ceilings.
