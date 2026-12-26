# The copilot panel says that its code did not load

- Date: 2026-12-26
- Area: phase 5, bus, copilot and mounted servers
- Pull request: from `t3/ready-lushly-dev-afd-5855`

When the web host's `copilot` chunk fails to load while a turn waits on it, the open panel now shows its normal failure
notice and takes another message. Before, it stayed on "streaming" until the person pressed Stop
([#5855](https://github.com/lushly-dev/afd/issues/5855)).

- **Who is told:** only the open panels of the session whose turn failed. A closed panel, a turn already stopped and a
  person who has since changed hear nothing.
- **What the turn had spent stays.** The failed turn was settled with zero tokens, which would have erased what an earlier
  part of a resumed turn had used.
- **The browser does ask again.** With the chunk's request blocked once, Chromium, Firefox and WebKit each asked the
  network for it on the next message and answered once. This was open after
  [#5706](https://github.com/lushly-dev/afd/issues/5706).
- **First load:** 102,324 bytes, from 102,329, of 102,330. The names of other chunks are in it, and their hashes alone
  move the figure by up to 18 bytes: over 200 random sets of hashes `main` had 102,316 to 102,334, and this 102,312 to
  102,330.

Verified on 2026-12-26 on Linux by `packages/web/test/browser/copilot-load.test.ts` in the three engines, which fails on
the code before in each, by `packages/web/src/copilot-lazy-retry.test.ts` and by `budget`.
