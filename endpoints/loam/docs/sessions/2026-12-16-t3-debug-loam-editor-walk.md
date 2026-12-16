# Clearing an open editor’s unsaved mark across sign-ins

- Date: 2026-12-16
- Area: every other area
- Pull request: [#5367](https://github.com/lushly-dev/afd/pull/5367), on `t3/debug-loam-editor-walk`

The [scheduled long walk](https://github.com/lushly-dev/afd/issues/5364) caught invariant 13 at sign-out on seed 702. A local replay took a
different path. The workspace tab’s save finished after sign-out while Atlas was active.
Signing back in restored a mark that no draft or pending close justified. The scheduled
failure may be the reverse transition. Its exact step 189 sequence has not been reproduced.

Local mode shares the editor across sign-ins. When the page clears an open tab’s mark and
names its document, the kernel now also removes the matching mark from held drafts.
The page sends this clear even when the save finishes between sign-out and the scope change
and the new session already reads the tab as clean. An agent cannot clear a held mark.
Provider mode keeps each person’s editors separate.

On 2026-12-16 the new kernel regression failed on the base with `EDITOR_TAB_DIRTY`.
The session settlement and editor command suites passed after the fix (89 tests).
The unchanged seed 702 passed all 400 steps with the kernel fix. A focused Chromium test
then reproduced a save finishing before the scope change rendered. It passed after the
editor sent the pending clear for the already clean tab.
