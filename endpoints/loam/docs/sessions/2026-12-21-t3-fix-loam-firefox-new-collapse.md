# Trace New's press when its Firefox and WebKit test fails

- Date: 2026-12-21
- Area: every other area
- Branch: `t3/fix-loam-firefox-new-collapse` (part of
  [#5490](https://github.com/lushly-dev/afd/issues/5490), which stays open)

Tests only. The failure in #5490 was not reproduced, so its cause is unknown and nothing is fixed.
`test/browser/engines/new-menu.test.ts` now prints, only when it fails, the press's events, the menu being
added, its panel opening and closing, each `aria-expanded` change, and whether New was replaced, then the
same again 5 s later. No assertion or timeout changed.

New moved from the title bar to the documents sidebar in
[#5509](https://github.com/lushly-dev/afd/pull/5509), after the failure and the presses below. They all
used the old button, so nothing here says whether the new one can fail the same way.

- **The failing run** (87f1c181, `verify.log` and `verify.host` in its folder on shadow-3): the test
  failed after 3.9 s, and the page recorded no error, violation or failed request. The host was idle, with a
  load of 1.1 to 2.7 on 12 cores.
- **Why its log cannot name the cause:** Playwright 1.65.1's click resolves even when no event reached the
  page. A lost press, a menu that opens late or never, and one that closes at once all fail alike.
- **Not reproduced** on `127f2adc0`, in Firefox 159: a temporary probe made 1,087 presses, each the first
  in a newly started browser, four or five browsers at a time. The menu opened in 34 to 247 ms every time,
  with no page error. The failing run was one suite alone, on `5440b7cf3`, whose title bar and
  `violet-select` differ. New's button and menu are the same in both.
- **CPU starvation is a different failure.** On one core shared with ten busy loops the menu opened after
  about 1 s (four presses), and the test failed 3 of 6 runs at the same line. Those runs took far longer
  than 3.9 s. A 10 s `expect.poll`, as `vitest.browser.config.ts` has, passed 6 of 6. It was left out
  because it could also hide the stall #5490 reports.

Verified on 2026-12-21, in Firefox, with #5509 merged:

- `pnpm -F @lushly-dev/loam-web test:firefox` passed (62 tests), and so did its `typecheck`.
- Seven faults were injected into copies of the test, and each copy failed. The traces told apart a click
  the page swallowed, `new-list` held for 2.5 s, a panel closed 30 ms after it opened, one closed in the
  same task, a sidebar removed as it arrived, and one replaced while the menu loaded. With the page closed,
  the test kept its own error.
- WebKit was not run here, since its suite needs macOS (D174).
