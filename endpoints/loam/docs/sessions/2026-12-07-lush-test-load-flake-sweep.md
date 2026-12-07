# Testing bug sweep: load-sensitive tests (#4569, #4570, #4596, #4597, #4598)

- Date: 2026-12-07
- Area: every other area
- Branch: `lush/test-load-flake-sweep`, for [#4569](https://github.com/lushly-dev/afd/issues/4569),
  [#4570](https://github.com/lushly-dev/afd/issues/4570) and
  [#4596](https://github.com/lushly-dev/afd/issues/4596) in Loam, and
  [#4597](https://github.com/lushly-dev/afd/issues/4597) and
  [#4598](https://github.com/lushly-dev/afd/issues/4598) in Umbel

1. **The autonomy section lost the command typed to explain (#4569).** Not load: every redraw of
   `loam-autonomy-section` (`chrome/src/settings/autonomy.ts`), which another write's event
   causes, built a new `#explain-command` input and cleared `#autonomy-explained`. A late redraw
   from the rule saved just before took the typed command or its chain, and P4-E13's explain poll
   waited its full 10 s. The section now keeps what is typed and the command asked last across a
   redraw, for the scope and project they belong to. It notes the command when it is asked,
   not when its answer comes, and asks again for it on a redraw. It drops an answer a later ask
   overtook. Two new Chromium cases in `web/test/browser/autonomy.test.ts`: one writes the cap
   around an explain; the other holds `autonomy-get` while a redraw lands. Built against the old
   chrome, the first failed (`expected '' to be 'tally-get'`). Against the review's first fix,
   the second failed as #4569 did (`expected 'tally-add: Ask first' to match /^tally-get:/`,
   after 11 s). A project switch rebuilds the section, so its scoping is defence, with no test of
   its own: a case that switched projects passed without it. The fix first took the `settings`
   chunk to 54,903 bytes against its 54,700 ceiling (CI's `budget`). With D115 over, it was trimmed
   rather than raised: one explain input kept across redraws, the scope key `read` already holds
   and one constant for the form's name. That brought it to 54,671.
2. **Wall-clock budgets asserted off CI (#4570, #4596).** Phase 0's 8.2 sets A1 to A4 as "Budget,
   Chromium in CI" and phase 7's section 9 holds P7-A5's 2 s in `loam.yml`'s uninstrumented step,
   but both tests asserted the figure on any machine. On this i7-4930K (12 threads), A2 took 2,639
   ms and A4 1,511 ms at a load of 16, and P7-A5's fastest of three 2,340 ms, where four `loam.yml`
   runs on the runner (one merge group and three pull requests) took A2 827 to 1,261 ms, A4 499 to 699 ms and P7-A5 803 to 1,122 ms. They
   are now asserted where `CI=true` and, elsewhere, recorded with the margin and held to four
   times the budget (`web/test/browser/accelerator-budget.ts`, with its units in
   `web/test/unit/accelerator-budget.test.ts`, and `kernel/src/builder/check.test.ts`). Each
   failure says how far over it is. Both specifications record the rule. Run with `CI=true` here,
   both failed with their margins (A2 348 ms over, P7-A5 1,736 ms over); run without it, both
   passed and logged theirs.
3. **Umbel (#4597, #4598):** the output-cap test's plugin gets a 60 s timeout, since it tests the
   cap and not wall time. The `move.lock` test waits up to 10 s for its exclusive lock instead of
   one `try_lock`. A test in the same binary that spawns a process can hold a copy of
   `open_space`'s shared lock between fork and exec. A lock `open_space` kept for good still
   fails.
