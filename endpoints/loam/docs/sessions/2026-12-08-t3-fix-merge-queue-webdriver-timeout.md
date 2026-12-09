# The desktop suite's lost WebDriver answers

- Date: 2026-12-08
- Area: every other area
- Issue: [#4432](https://github.com/lushly-dev/afd/issues/4432), under epic [#3396](https://github.com/lushly-dev/afd/issues/3396)
- Branch: `t3/fix-merge-queue-webdriver-timeout`

P5-A1's scenarios on `Desktop on Linux` fail about once in 75 runs. A `copilot-message-send` poll
(`POST /execute/sync`) gets no answer for the rest of its 120 s budget, while `tauri-driver`,
`WebKitWebDriver`, the app and its web process all sleep at 0% CPU. The failure is not tied to one
scenario. The three Linux logs of 2026-12-08 also show the bus failing to activate
`org.freedesktop.secrets`. That activation fails about 30 s before each stall begins, so it does not
explain the stall; its 50 s cost per run is filed as
[#4724](https://github.com/lushly-dev/afd/issues/4724).

It did not reproduce on shadow-3 (WebKitGTK 2.52.6, as on the runners), under
`dbus-run-session -- xvfb-run -a`:

- 80 runs of `test/scenarios.test.ts`, four at once.
- 60 runs of `test/models.test.ts` then `test/scenarios.test.ts`, so the Secret Service activation
  was pending as it is in CI.

That is 1,260 scenario runs with no stall. The evidence so far points at WebKitWebDriver's automation
session, which this repository does not own, but nothing has proved it. So the harness now fails a
stall sooner and records more when one happens:

- `pollPageJob` gives one WebDriver command `answerMs` (30 s) to answer, however much budget is left,
  and refuses one that is not positive. A start or poll answers in milliseconds whether or not the
  job is pending, so a lost answer now fails in 30 s, not 120 s. The `WebDriverStallError` names the
  bound it hit.
- `processNote` adds where each process's main thread sleeps (`/proc/<pid>/wchan`). An event loop
  that is only idle waits in a poll (`do_poll`, `ep_poll`, `poll_schedule_timeout.constprop.0` and
  the like); a thread blocked on a lock or a synchronous call waits elsewhere. The next stall in CI
  will show which it is.

A one-time rerun of a stalled P5-A1 file, on Linux and only when no process was busy, was built and
reviewed in this session but is not in this change. The repository contract "Loam's exit tests
cannot pass by retry" exists so that `scripts/loam-exit-check.mjs` never reads a pass on a second
try as a plain pass, and P5-A1 is an exit row, so weakening it is the owner's decision. The rerun is
kept on the local branch `t3/4432-stall-rerun-proposal` (commit `de0596a5f`) and asked in
[#4432](https://github.com/lushly-dev/afd/issues/4432).

Verified 2026-12-08:

- `test/harness-sync.test.ts` covers the new bound, for a poll and for a start, refuses an `answerMs`
  that is not positive, and reads a sleeping child's wait channel on Linux and none elsewhere.
  Without the bound, the poll case waits out its 10 s budget and fails.
- `test/scenarios.test.ts` and `test/harness-sync.test.ts` pass under the desktop configuration.
- `tsc`, Biome and `scripts/repository-contract.test.mjs` pass.

#4432 stays open until a stall in CI shows its wait channels.
