# Bug sweep 3: V9's busy state in the desktop's mail test, New's anchor in WebKit, and a monotonic stall clock

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4629](https://github.com/lushly-dev/afd/pull/4629), on `t3/loam-bug-sweep-3`

Since #4560 merged (2026-12-07T13:15Z), loam-desktop's "Desktop on Linux" failed 11 times on first
attempts to 20:08Z: A-T7 eight times, the harness's "sent late" unit twice, P5-A1's
`approval-health` once (the #4432 signature) and P6-D4's store-file count once. Every A-T7
failure came after #4498 (F7k) merged at 14:55Z.

[#4604](https://github.com/lushly-dev/afd/issues/4604): A-T7 timed out on "reply 4's Save" seven
times and on "Ada's reply alone to be chosen" once, each time with the app idle. V9's controller
makes a reply row editable, and takes a choice, only while it is not `acting`, and `acting` spans a
Save's `mail-replyset-update` and the read again after it. The test waits for the engine to show the
first reply saved, which happens inside that span. Its `editable` check then read the field's
`readonly` attribute, drawn a frame late, and an idle state that left out V9's `replysetBusy`. So it
typed Bea's reply while V9 was still acting: `typeReply` dropped it, and Save never became
enabled. `inMailApp` now counts `replysetBusy` as busy. `type` and `check` refuse, and are retried,
unless the app is idle and the control takes input, checked in the same script that acts. Not run
here: the desktop suite needs tauri-driver and the Tauri build. The mechanism is from the code and
the eight logs.

The harness's "sent late" unit failed twice with an `outstandingMs` of 99 against a grace of 100.
The grace loop resolves only once `Date.now() - sentAt` reaches 100, and `outstandingMs` is read
after it, so 99 means the runner's wall clock stepped back. `pollPageJob` now times its budget,
grace and stall with `performance.now()`, as the "sent late" unit now does too. A new unit sends
the poll that never answers inside the budget's last 100 ms, steps `Date.now` back an hour while it
is out, before its grace, and expects the stall raised and timed by the monotonic clock. It hung on the
old harness and passes on the new. P6-D4's quiet wait uses the same clock.

[#4432](https://github.com/lushly-dev/afd/issues/4432) recurred in run 47869053904 with #4560's
process note: P5-A1's `copilot-message-send` poll had no answer for 109,418 ms of its 120,000.
tauri-driver, WebKitWebDriver, the app and its WebKit web and network processes were all asleep
at 0% CPU, at a load of 0.69 on 4 CPUs. So it was neither a busy page nor an overloaded runner: an
`execute/sync` answer was lost with nothing running. No code path in the scenario raises a native
prompt. #4432 and [#4461](https://github.com/lushly-dev/afd/issues/4461) stay open.

P6-D4's store-file test counted 25 journal rows against 24 before, though all eight frame calls
were refused with "no invoke" and never reached Tauri. The extra row was the shell's own kernel,
most likely still journaling `app-open`. The test now takes its counts once they have stood still
for a second, and on a mismatch it prints the rows written since.

[#4572](https://github.com/lushly-dev/afd/issues/4572): New slots no trigger into its
`violet-menu`, so the menu's anchor, an empty inline-flex span, has no size. Firefox and Chromium
still place the panel from it, over the lower half of the New button. WebKit (Playwright's 2388
build) lays the panel out but neither paints it nor hit-tests it for events: a pointer press at an
entry's centre reached the sidebar's header under it. Any later style change to the anchor makes
WebKit paint it. `loam-new-menu` now gives `violet-menu::part(anchor)` the host's box (`display:
flex; block-size: 100%`), so the anchor is the button and the panel opens below it in every engine.
The new `engines/new-menu.test.ts`, in the Firefox and WebKit shards, checks that the entry is
below the button, that the press lands on the entry, and that it creates the note. It failed in
both engines before the change and passes after. Chromium's `documents/new.test.ts`,
`apps/builder.test.ts` and `documents/accessibility.test.ts` pass (37 tests). The `new` chunk
measures 17,261 of its 17,366 ceiling, with no raise.

WebKit ran here from a private copy of Playwright's build, with libavif, libevent, the gst
codecparsers and their AV1 libraries extracted from Ubuntu's archive into its `sys/lib`. Other
WebKit suites (`apps/native.test.ts`, `apps/view.test.ts`) fail in that copy on `main`'s code too, so
CI's WebKit job is the check for them.

- No changeset: `loam-chrome`, `loam-web` and `loam-desktop` are private. No parity follow-up: the
  change is Loam's TypeScript only.
