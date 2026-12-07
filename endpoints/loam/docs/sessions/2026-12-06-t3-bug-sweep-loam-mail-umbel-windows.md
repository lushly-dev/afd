# Bug sweep: an identity flake, Mail's record-failure wording and a desktop press

- Date: 2026-12-06
- Area: every other area
- Pull request: [#4482](https://github.com/lushly-dev/afd/pull/4482), on `t3/bug-sweep-loam-mail-umbel-windows`

[#4383](https://github.com/lushly-dev/afd/issues/4383), the identity flake, was the test, not the
delete. A fresh provider seeds a bootstrap `loam_join` row with a random 32-character id, and the
test counted leftovers with `id LIKE 'lj_%'`. SQLite's `LIKE` ignores case and reads `_` as any
character, so whenever that id began with "lj" in any case (about one run in 960) the bootstrap row
counted as a seeded one left behind. The count now uses `GLOB 'lj_*'`, and the test adds another
person's join with an `LJ` id, which the old count took and the new one leaves, so the case runs on
every run. A probe confirmed the bootstrap row; 60 runs of the old test alone passed, as the odds
predict.

[#4290](https://github.com/lushly-dev/afd/issues/4290): `mail-replyset-send`'s
`OUTBOUND_RECORD_FAILED` suggestion said the remaining replies were not sent, though `remaining`
counts the reply the provider accepted. The whole send now gives the part send's words: the provider
accepted this reply, and no reply after it was attempted. Code, message and details are unchanged;
engine.spec.md 10.3 says so. `engine/tests/replyset_record_failed_suggestion.rs` drives the failure
with a SQLite trigger that refuses the `sent` record, for both sends.

[#4307](https://github.com/lushly-dev/afd/issues/4307), the desktop A-T5 timeout, is hardened, not
proven. FAST draws `?disabled` on the next animation frame, but the Mail app's actions check
its busy states at once and drop a press while any of them is set. The test read only the
drawn button, so it could press one drawn enabled and see nothing happen. Its `enabled` and `press`
now also need the element's own `changing`, `waitingBusy`, `screeningBusy` and `storiesBusy`
clear, and the timeout's state dump shows them. The job runs on Linux only, so it was not run
here; the issue stays open until the job has run clean for a while.

[#4325](https://github.com/lushly-dev/afd/issues/4325) is not fixable on `main`: V9's
`replysets.ts` arrives with F7k ([#4308](https://github.com/lushly-dev/afd/issues/4308)), still on
its own branch. The claim was released, with a comment saying so.

Verified 2026-12-06 on macOS, Node 26: the identity file's 13 tests; the mail engine's new test and
`f7j_whole_send_unchanged`; the desktop test's typecheck (the WebDriver job not run).
