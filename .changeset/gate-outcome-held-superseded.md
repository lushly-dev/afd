---
"lushly-botcore": patch
---

### Fixed

- **A `superseded` or `unresolved` pair written before a later run of its workflow on its pull request was listed is not counted as one while that run is unread** (#4527). Nothing withdraws a pair line, so the label written earlier stayed in `gate-outcome-report`, `gate-outcome-replay` and the collection's `superseded` and `unresolved` counts until the later run's jobs were read. All three now leave such a pair out while that run's jobs are unread and it was created inside the CI window a collection still reads, as a failure with no line is held (#4471). A collection now keeps that window's start in its state (`ci.start`), and the report and the replay hold pairs by the latest start among machines whose collection read GitHub, never by their own window, so a run no collection will read again holds nothing (at worst a pair another machine will still pair counts until then, as before). A record whose collections wrote no start holds nothing until it is collected again. The line itself stays in the record; once the run is read the pair is made again.
