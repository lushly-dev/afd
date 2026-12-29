# Keep focus in the menu when a document opens

- Date: 2026-12-29
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6405` for [#6405](https://github.com/lushly-dev/afd/issues/6405)

A new note took focus from New when the person reopened the menu before the
tab appeared. The editor now checks for another press before taking focus,
including after it waits for the tab to render.

On December 29 the Chromium test failed for a note before the fix and passed
afterwards. A connected label already respected the next press. Both New and
the row menu kept focus when the connected app's page arrived late.
