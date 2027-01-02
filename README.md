# Violet overlay walkthrough for #6748

Is the next keyboard target clear after each dismissal?

Chromium on Linux, 900 by 440 CSS pixels, synthetic controls, built from 5da487bbb1fee4f96ab3e4f992ae92e073925d18. Blue outlines show focus.

- 01–03 show Escape from Save, focus returning to Options, and closing after focus moved to Next.
- 04–05 show Enter on the teaching tip close button and focus returning to Help.
- 06–07 show an external anchor removed before resize. The surface keeps the same rectangle.
- 08 shows the settled 12 px gap after a teaching tip scales into place in a right-to-left section.
- 09–10 show an open popover switching from below to before in that section.
- The six component images show before on the right and after on the left on a right-to-left page. The measured gap is 12 px on each side.

The browser checks assert focus, rectangles and distances. The factory evidence route accepts stills only.
