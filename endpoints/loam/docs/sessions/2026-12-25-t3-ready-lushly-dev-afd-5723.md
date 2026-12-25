# Mail's Undo stays after an undo that could not reach the provider

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5723`, for [#5723](https://github.com/lushly-dev/afd/issues/5723)

Undo in Mail's list emptied the last action's operations before it tried, so when the provider could not be reached the
button went away with the change still in place.

- **An operation whose undo failed in a way that offers Retry is kept**, so a second press tries it again. When only
  some of an action's undos failed, only those are kept.
- **A refusal that cannot pass still removes it**, such as "Already undone".

Verified on 2026-12-25 on Linux by `plugins/mail/app/test/changes-undo-retry.test.ts` and the rest of the app's unit
suite.
