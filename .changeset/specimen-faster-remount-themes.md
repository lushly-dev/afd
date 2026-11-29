---
"@lushly-dev/specimen": patch
---

`pack-check` and `themes` spend less time on work nobody reads (#2910, #1069).

- The example remount in a pack build no longer runs the accessibility check: it is compared on the elements it shows alone. On violet-elements (410 cases, 6 workers) the remount phase went from 27 to 28 s to 18 to 22 s, with the same pack, the same 329 examples and the same 65 left out for the same reason.
- `themes` renders each frame without the page's capture: no observation, source and lockfile provenance or accessibility tree, only the screenshot and the theme the page rendered in. Its PNG decode allocates nothing per byte or pixel, and Chromium encodes these throwaway frames for speed. On violet-elements, light and dark over 410 stories went from 74 s to 60 to 64 s, against 22 to 26 s for `runSuite`: a frame now costs about 1.2 times a suite render, down from 1.6, with every report's status unchanged.
- A themes frame is a new `frameOnly` render request to the native host, which only `themes` sends: `specimen-run` with `--capture none` or `failed` and a screenshot behaves as before. A host built before this release ignores the field and captures in full, which gives the same reports more slowly.
