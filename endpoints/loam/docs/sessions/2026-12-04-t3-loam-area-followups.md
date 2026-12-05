# Phase 5 follow-ups #4179 and #4180: an app's sticky taint, and overlays under taint

- Date: 2026-12-04
- Area: phase 5, bus, copilot and mounted servers
- Pull request: the one that adds this file, on `t3/loam-area-followups`

Two of the three measures the owner decided in
[#3580](https://github.com/lushly-dev/afd/issues/3580), both in
[phase 5's 5.3](../phases/5-copilot/spec.md#53-taint):

- An app that received a mount's result, on any call, now taints the copilot whenever its own code answers it
  ([#4179](https://github.com/lushly-dev/afd/issues/4179)). Its notices, its selection and what a person attaches from it
  taint too. Until now it could read its mail in the background and hand the text over later as its own.
- A tainted copilot's toast is asked about first ([#4180](https://github.com/lushly-dev/afd/issues/4180)). `modal-open`
  and `prompt-open` already refused every agent, and still do, without a question first. An app's handler the copilot
  called can open none of the three, as it can make no other change; a test now pins that.

A cost to know: an app that reads mail once taints every copilot session that calls it, for the store's life, even when
the answer has nothing of the mail in it.

The change took `late-copilot` from 131,662 bytes over its ceiling of 131,800 (132,733 as first written). The ceiling is
not raised: a waiting specialist's resumption moved to a chunk of its own, `copilot/resume-delegation.ts`, loaded by the first turn
that holds one, and `late-copilot` is 131,588. A turn stopped while that loads starts nothing, and one whose load fails
ends as failed.

Verified 2026-12-04 on Linux: the kernel's units and `loam-web`'s size budget. The new taint tests fail without
the change to `taint.ts` and `enforce.ts`.

The browser and desktop suites serve `mailfixapp` from a second copy of its handlers, in `kernel/scenarios/host-seed.ts`.
That copy missed the two commands added here, so the app failed in Chromium while every kernel unit passed (P5-B4's
`plugin-catches-up-from-engine`). Both copies are complete, and `mailfix.test.ts` now compares each with the manifest.

`test/browser/budget.test.ts` fails on the machine used, with this change and without it. A4 took 1,320 to 1,366 ms on
`main` against its budget of 1,000. A2, the replay of 10,000 entries, has a budget of 2,000: 1,984 to 2,068 ms on `main`
over eight runs, over budget in five, and 2,003 to 2,111 ms with this change over ten, over budget in all. One run of `loam.yml`
on `main` took 876 ms for A2. The other 684 browser tests pass. The desktop's Rust and WebDriver suites did not run
there, since it has no GTK libraries.

Two independent reviews found defects that are fixed here: a forged source, a confirmed run whose outcome could be read
before its mark was kept, a result with nothing labelled content, notices and selections, and attachments.

Left: the third measure, 5.1's labels on the desktop's inbound results
([#4181](https://github.com/lushly-dev/afd/issues/4181)), and
[#4192](https://github.com/lushly-dev/afd/issues/4192): text an app passes to another app as input or keeps in other
shell records, and whether a tainted copilot's `notification-push`, `popover-open` and `dialog-open` are lowered too.
