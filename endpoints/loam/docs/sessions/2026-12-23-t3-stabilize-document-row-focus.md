# The Links test focuses its row once it shows

- Date: 2026-12-23
- Area: every other area
- Pull request: on `t3/stabilize-document-row-focus`, for
  [#5604](https://github.com/lushly-dev/afd/issues/5604)

- **What went wrong.** The P2-D8 test of a delayed Links response makes a project's first note and focuses its
  row at once. The row joins the page while Recent's group of rows is still hidden for having been empty, and a
  browser ignores focus on a hidden row. A probe saw the new row hidden as it joined in 72 of 72 tries; in the 5
  where the menu did not open, nothing had taken focus. Focus never left the row: it never got there.
- **A person does not lose focus this way.** A focused row of the sidebar kept focus while the tree read again
  after five new notes and a rename that moved it. An arrow key pressed in the moment before a new group shows
  can do nothing, and focus stays where it was. A read that fails hides the tree, focus with it; that was read
  in the code, not tried.
- **The fix is the test's.** It waits for the row to show, then focuses it, and so does the other test that
  focuses a branch's first row right after making it. The row menu's Tab test now makes a note between the focus
  and the key, and expects the same row to have focus.
- **Left: the list in main.** `loam-documents-section` replaces its rows at each read, so a focused title link
  does lose focus to the page when any document changes. It is a follow-up in the status document.

Verified on 2026-12-23 on Linux, Node 26, in Chromium, with the host's own load at about 30 on 20 cores. The
test as it was and as it is ran in turn, one at a time, 120 times each: 5 of 120 timed out before the change, and
0 of 120 after. The Tab test's new check fails with `loam-tree` changed to make its document rows again at each
read, and passes on the tree as it is. All 31 tests in `web/test/browser/documents/new.test.ts` pass.
