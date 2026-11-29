---
"lushly-botcore": patch
---

### Fixed

- **`bloat-sweeper` defect filing (v1.3.2) refuses a path whose readings disagree.** `defect-sweep.mjs` resolved `--test-file` and the test command's paths with the OS's realpath, which on Windows collapses `subdir/link/..` by name before following `link`; a runner that follows the link first, such as Git for Windows' bash, could then run a file outside the repository while the attached source came from inside it. The reverse held on every platform: through a link the path stayed inside, while node, reading `..` by name, ran a file outside. A path now has to name the same file both ways, each component resolved with its links before a later `..` and the whole read by name, or it is refused.
