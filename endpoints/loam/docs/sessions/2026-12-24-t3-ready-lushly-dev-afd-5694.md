# A replay keeps the question an app's nested call raised

- Date: 2026-12-24
- Area: phase 1, the app contract
- Pull request: on `t3/ready-lushly-dev-afd-5694`, for [#5694](https://github.com/lushly-dev/afd/issues/5694)

`replayKernel` answered an app's nested call from its record and never wrote the confirmation that call raised, so a
later read or answer of it stopped the replay with `REPLAY_DIVERGED`. Shown on `main` at `1dbbc8297`, at
`confirmation-get`, `prompt-settle` and `notification-act`.

- **The replay asks again** ([7.6](../phases/1-app-contract/spec.md#76-journal-behaviour)) at the nested call's own
  place in the journal, in the state it was asked in: the gates run on the entry's own context and tape, and the handler
  alone is answered from the record. What they wrote is hidden until the top-level call has replayed, as the journal's
  order counts a nested write as that call's, so a read journaled between the two still does not see it.
- **A question that ended while the app's call still ran**, declined or withdrawn, is journaled as ended after that call.
  A second call the app made in between waits for that entry in the replay, then counts on the decline or asks anew as
  it did live. A journal that stopped, or whose page closed, before that entry still replays.
- **It still stops** at a changed or missing answer, at a question the replay asks otherwise or not at all, and at one
  in the name of an app that may not make the call. The `calls` grant is checked without the connection, as a replay
  connects to no mounted instance.
- **Testing code alone:** `packages/kernel/src/testing.ts` and the new `testing-asks.ts`. Live calls, confirmations and
  the journal's format are as they were.
- **Left as it is:**
  - An answer the journal lacks passes when the page ends in an app's call or with one unfinished and nothing reads
    the question later: such a journal looks like one that stopped before the answer. It passed before too.
  - A journal cut between two asks of a handler that had already returned can stop, as the replay runs that handler past
    the cut.
  - A second call that waits is asked again in the state the entry it waited for left. If the person also changed the
    app's trust or opened it in between, the replay can still stop there, as it did before.

Verified on 2026-12-24 on Linux by `packages/kernel/src/testing-asks.test.ts` and the rest of the kernel's suite.
