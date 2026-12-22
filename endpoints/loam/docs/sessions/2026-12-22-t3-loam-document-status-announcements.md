# Document status messages cleared and repeated

- Date: 2026-12-22
- Area: every other area
- Pull request: PENDING on `t3/loam-document-status-announcements`, for
  [#5559](https://github.com/lushly-dev/afd/issues/5559)

- **A message goes with its project and person.** The documents section kept "Atlas brief restored" after a
  switch to a project with no tabs, and a restore that ended late said it there. The section now clears its
  status when the project or person changes and drops an earlier one's result, as the sidebar already did.
  A count asked for before the change is no longer said after it either.
- **A message said again is a change.** The section and the sidebar set the same text twice for two documents
  with one title, so the live region did not change. Both now empty the region, wait for the render, then
  set the text, and the newest message wins.

Verified on 2026-12-22 on Linux, in Chromium: the five tests in `web/test/browser/documents/status.test.ts`
failed on the unchanged app and pass with the change. What a screen reader says was not tested.
