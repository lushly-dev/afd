# Autonomy explain click lost to a redraw (#4569)

- Date: 2026-12-13
- Area: phase 4, settings, experiments, notifications, overlays
- Issue: [#4569](https://github.com/lushly-dev/afd/issues/4569)
- Branch: `t3/tally-redraw-cap-suggest`

P4-E13's explain poll read `tally-add: Suggest only` while waiting for `tally-get` in the merge
queue on 2026-12-11. The cause is a lost click, not a slow answer: the cap's write shows "Your cap
is saved." before its read draws the section anew, and every draw built a new explain form. A
press on the old Explain button and a release on the new one fire no click, so `tally-get` was
never asked, and the redraw's repeat of `tally-add` (from #4622) drew the chain under the new cap.
A person clicking during a redraw lost the click the same way.

The explain form is now built once and stays attached: a draw removes and redraws only what comes
before it, and keeps the form and the health section in place. Its button asks in the scope drawn
last.

Verified on shadow-1 on 2026-12-13. A new Chromium case in `test/browser/autonomy.test.ts` presses
Explain, draws the section anew with a cap write, then releases. Before the change it failed with
`expected 'tally-add: Suggest only' to be 'tally-get: Suggest only'`; after it, the file passed
13 of 13 tests on 6 runs. `tsc --noEmit` passed for `loam-chrome`.
