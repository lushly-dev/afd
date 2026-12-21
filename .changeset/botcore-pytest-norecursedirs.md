---
"lushly-botcore": patch
---

### Fixed

- The test discovery check now reports tests skipped by pytest's `norecursedirs` globs, including nested directories matched by `build*`, `.*` and `*.egg` (lushly-dev/afd#5282).
