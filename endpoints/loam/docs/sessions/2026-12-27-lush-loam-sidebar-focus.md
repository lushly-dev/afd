# Focus leaves the documents sidebar for the new section in WebKit too

- Date: 2026-12-27
- Area: every other area
- Pull request: on `lush/loam-sidebar-focus`, for [#6128](https://github.com/lushly-dev/afd/issues/6128)

With focus on a row of the documents tree, an agent's `section-open {"section":"projects"}` left focus on the page's
body in WebKit. Chromium and Firefox moved it to main and then to the "Projects" heading.

- **Why:** the shell hides the sidebar as soon as the new layout closes it, and WebKit takes focus from a hidden
  element at once. The documents chunk's `sync` asks whether its sidebar holds focus only later, after its chunk has
  loaded and its queue has reached it, and by then it finds none.
- **The fix:** the documents chunk listens on each documents sidebar it makes. A `focusout` from it while the
  shell's sidebar part is hidden, with focus going nowhere, marks the part. `sync` takes the mark only as it removes
  the sidebar, and treats it as focus it held. Focus then goes to main and then to the section's heading, as it
  already did in Chromium. The listener exists whenever the sidebar does, so it hears the loss in time. WebKit fires
  the `focusout` as it takes focus from the hidden sidebar.
- **Focus landing anywhere in the shell ends the mark.** The review found that pressing Ctrl+B (Cmd+B on a Mac) on a
  row, which closes the sidebar and hands focus to its toggle, left an earlier version's note set, so a later app
  opening moved focus from the body to main. Setting the mark now adds a one-time `focusin` listener on the shell's
  shadow root, which ends it. A `focusin` listener on the document never hears a move between two of the shell's
  parts, since both ends retarget to the shell. An earlier version also asked whether focus was still on the body; the
  `focusin` covers that, and dropping it kept the `documents` chunk small enough to go ahead of the sidebar stack.
- **Meant: any layout close that drops focus counts.** Narrowing the window into the compact class with focus on a
  tree row closes the sidebar too, and in WebKit focus then sits on the body. The mark stays until focus lands
  elsewhere, or until a documents sync takes the sidebar away and moves focus to main. That follows 5.8's rule that
  focus is never left on something hidden or gone. Any focus that reaches the shell's shadow root ends it sooner,
  whether the person moves it or the shell does, as when a compact drawer hands focus back to what opened it.
- **The documents panel's own controls only.** Focus on the shell's sidebar resize handle, a sibling of the panel,
  is not covered: the second review found it left on the body in Chromium when Projects opened. That is the shell's
  part, not this section's, and the 5.8 paragraph says so.
- **Where it lives.** The first version kept the note in the shell, in first paint, as the issue asked, because the
  `documents` chunk was then 71 bytes over its ceiling with it. With #6299, main's first paint reached 102,414 of
  102,330 bytes gzipped with that version, and the merge queue refused it. The `documents` chunk had room again by
  then, so this version adds nothing to first paint: 102,311 bytes on main e27dc6f196 with it and without it, and
  102,200 with #6245's head e2fc0e414 merged in. It adds 173 bytes to the `documents` chunk, 73,497 of its 73,980
  against main's 73,324.
- **On a Mac.** CI's WebKit job on macOS passed the first test on the earlier version. The second test now presses
  `ControlOrMeta+B`, since Mod+B is Cmd+B there.

Verified on 2026-12-27 with the new `test/browser/documents/sidebar-focus.test.ts` in Chromium, Firefox and WebKit
(`vitest.engines.config.ts` now lists it). Without the fix it failed in WebKit each time, with focus on the body; with the
first version it passed 10 times in a row. The test waits for the page to settle after the open before it focuses
the row. Without that wait, one run in four left focus on the row with the sidebar still showing. Its second case,
closing the sidebar by hand and then opening Tally, failed with focus on main before the `focusin` fix. In this
version it passes in WebKit even with that listener taken out, so Ctrl+B sets no mark here. The third case closes the
sidebar through `layout-set`, which moves no focus, then focuses the toggle and opens Tally. With the listener taken
out it failed in WebKit with focus on main. The fourth review asked for a control that does not lean on the Projects
section, which focuses its own heading from the body: the second case now closes the sidebar through `layout-set` and
opens Tally with no other move, and expects focus on main. Without the fix it and the first case failed in WebKit twice
in a row, with focus on the body; with it, all four cases pass in WebKit, Firefox and Chromium. The cases wait on the sidebar going, not on Tally's view, which Playwright's WebKit on Windows never
rendered here; the agent's `app-open` waits for that view, so they open Tally through the kernel.
