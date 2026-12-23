# Loam Documents keyboard focus · AFD #5651

Can you follow the blue focus ring when the list changes?

Chromium on Linux under Xvfb, 1100 × 690, built Loam with synthetic local notes.
The browser used its own window focus, with Playwright focus emulation disabled.
The checks read the focused control through the shadow root after each change.

1. [New](01-new.png) keeps focus on New Blank note after a fresh read of the empty list.
2. [Before](02-before.png) shows focus on Sketches, between two notes.
3. [Moved](03-moved.png) shows Sketches last. While another window was active, a command renamed Field notes to Field guide and moved it first. Focus followed Sketches.
4. [Last](04-last.png) shows Project ideas taking focus after Sketches leaves the list.
5. [Trash](05-trash.png) shows focus on Restore Sketches after Project ideas enters Trash.
6. [Restored](06-restored.png) shows the remaining Restore button after Enter.
7. [Heading](07-heading.png) shows the Trash heading after Enter restores the last note.

The browser suite also checks the next row, a rename of the focused note, sidebar focus, scroll position and Show more. The gateway accepts stills. No video is attached.
