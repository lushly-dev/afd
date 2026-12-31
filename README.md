# Violet menu move and fast Tab

Does focus stay on Next when Tab leaves the menu before its first animation frame?

1. Open Actions. Rename takes focus.
2. Move the menu to the second toolbar. The native panel hides, and the menu and trigger both report closed.
3. Click Actions once. Rename takes focus again.
4. Press Escape, reopen from the trigger, then Tab before the first frame. Next retains focus after the frame runs. The panel, menu and trigger agree that it closed.

Chromium with synthetic controls and a real Tab key. The last step holds animation callbacks until Tab completes to reproduce the timing reliably. The footer reads the component property, trigger attribute and native popover state. The three-engine tests also verify event counts and the queued opening case.
