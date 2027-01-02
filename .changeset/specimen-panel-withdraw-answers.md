---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
---

Withdrawing a `panel-review` run now marks provisional `answer` decision records created by that run as withdrawn (`withdrawn: true`, `withdrawnAt`, `withdrawnReason`) without modifying person-made answers or other runs, and `specimen-review` and `decision-list` exclude withdrawn provisional panel answers so questions answered only by the withdrawn panel reopen (#6754).
