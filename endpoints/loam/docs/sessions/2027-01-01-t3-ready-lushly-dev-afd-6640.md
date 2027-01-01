# Keep the inbox reader open across tied timestamps

- Date: 2027-01-01
- Area: phase 4, settings, experiments, notifications, overlays
- Issue: [#6640](https://github.com/lushly-dev/afd/issues/6640) on `t3/ready-lushly-dev-afd-6640`

Inbox refresh follows the kernel's descending time and ascending ID order. It stops once it
reaches or passes the previous last notice, including when that notice was archived.

Both cases failed in Chromium on `0a37a885e9` and passed with the fix in the January 1
`input-words.test.ts` run. The reader kept its part, scroll position and keyboard focus.
Sharing the grid and focus rules kept the inbox at 13,269 of 13,400 bytes in `budget`.
