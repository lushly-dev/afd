# Split groups and the compact drawer keep the right group and focus

- Date: 2026-12-22
- Area: every other area
- Pull request: on `t3/loam-editor-focus-repair`, for [#5558](https://github.com/lushly-dev/afd/issues/5558)

All in the chrome. No kernel change.

- **Width.** The editor area decided which groups to hide only while rendering, and crossing 640 px renders nothing.
  The `documents` chunk already watched the shell's presentation for the inspector's drawer; it now also asks the
  editor to render when its groups disagree with the class. The sidebar reads the class as its row's menu opens.
- **Drawer.** The inspector drawer's focus repair now serves the sidebar's too. It also counts focus on something
  hidden as lost: the browser takes focus from a hidden element only as it next renders, so a check for the page's
  body alone missed it when the document rendered before the drawer closed.
- **Move onto a twin.** Focus goes to the tab id `editor-move` returned, whether the tab or its editor had it.
- **What counts as hidden** is asked of the deepest focused element: a dialog's or a drawer's own host is
  `display: contents`, for which `checkVisibility()` is always false (found in review).

The three checks the issue asked for, the first two kept as Chromium tests, Discard by a probe that was not kept:

- **An agent's call that hides the editor in use dropped focus to the page.** Fixed with the hidden group, by the same
  line: focus goes to the group's active tab.
- **A pinned tab the person had scrolled to was left off-screen.** Fixed, for the active tab and for one pinned from its
  menu. An agent's pin of an inactive tab scrolls nothing.
- **Discard in the close prompt: not changed.** With focus on the tab, it goes to the next tab. With focus in the
  editor, it goes to main, which 5.8 allows: the prompt's opener has gone, so the shell sends focus there.

Verified on 2026-12-22 on Linux in Chromium, by `packages/web/test/browser/documents/split-focus.test.ts`. The `editor`
chunk's limit is unchanged; three duplicated key branches in `editor-group.ts` were folded to make room.
