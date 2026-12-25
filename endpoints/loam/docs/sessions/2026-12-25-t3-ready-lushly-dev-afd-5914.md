# Mail's Undo stays when five changes already wait for approval

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5914`, for [#5914](https://github.com/lushly-dev/afd/issues/5914)

An undo refused because five changes already wait for approval left nothing to undo, though it could work once one of
them is settled.

- **An operation whose undo is refused with `POLICY_LIMIT` is kept**, so a second press asks again.
- **An undo that already waits for approval still removes it.** Both refusals offer the waiting list, so the code
  decides, not the offer.

Verified on 2026-12-25 on Linux by `plugins/mail/app/test/changes-undo-retry.test.ts` and the rest of the app's unit
suite.
