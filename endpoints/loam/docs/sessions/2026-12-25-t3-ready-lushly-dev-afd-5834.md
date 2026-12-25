# A replay holds a question while its confirmed call runs

- Date: 2026-12-25
- Area: phase 1, the app contract
- Pull request: on `t3/ready-lushly-dev-afd-5834`, for [#5834](https://github.com/lushly-dev/afd/issues/5834)

`replayKernel` stopped with `REPLAY_DIVERGED` at a question that was withdrawn or answered again while the call its first
confirm started still ran. Shown on `main` at `caab5d3e6` for a top-level call and an app's nested one, native and
mounted.

- **The cause, in two parts.** Live, the first confirm claims the question in the inbox before it runs the call, and the
  page marks it as acting until the confirm returns. The journal holds neither, and holds the second action first. So
  before the run's entry the replay found the question free, and withdrew it, declined it or ran the call for the second
  action. After the run's entry it had settled the question, and answered `confirmed` where the live page still said
  `pending`. The issue's likely cause was the second part.
- **The replay holds the question for that one action** ([7.6](../phases/1-app-contract/spec.md#76-journal-behaviour)),
  its first confirm being proved by the run the journal records under it, then lets it go. The action's own handler
  still answers, so a changed answer, a question nobody asked and an action by one who may not still stop the replay.
- **When the run ended** is read from the two entries' clocks: a run stores its outcome before it is journaled, by a long
  way when the app's call that asked still runs. For a withdrawal running at that very moment the journal cannot tell
  which of the two answers is right, so either is taken, and no other. The same holds where a group's confirm passes from
  one question to its next.
- **Testing code alone:** the new `packages/kernel/src/testing-running.ts`, its call in `testing.ts`, one read added to
  `testing-asks.ts` and an option of the `trusted-app.ts` test fixture. Live calls, confirmations and the journal's
  format are as they were. Live, the call ran once in every order tried.
- **Left as it is**, each of which stopped the replay before too:
  - A journal that ends before the confirmed run's entry does not show that the question was claimed, so the replay
    stops at the second action.
  - A journal that ends between a second answer given after that run and the first confirm's own entry. A withdrawal
    there replays.
  - A group's confirm whose first question the person confirmed alone between the group's check and its turn.
  - Other things done while a confirmed call runs: an app's `confirmation-list`, which leaves the question out, two
    `notification-read` calls at once, and a change of the app's trust or of whether it is on.
  - An app's question about another app's call, withdrawn in the moment between that run's outcome being stored and its
    last reading of the clock, which it takes only if the other app received a new source's content in that run.
- **Not detected:** a journal whose first confirm was removed, and the rest renumbered, still replays for an action
  journaled before the confirmed run. It reads as one whose page closed before that confirm was journaled.

Verified on 2026-12-25 on Linux by `packages/kernel/src/testing-running.test.ts`, the rest of the kernel's suite and about
1,700 journals of random overlapping answers, each replayed with and without the change: none of these that replayed
before stopped. They held no group whose confirm refused a question it had to ask alone. Review found that case stopped
where it had not, and a test now holds it.
