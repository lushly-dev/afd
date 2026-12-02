---
"@lushly-dev/specimen": patch
---

`exportPack` reports guide, guide-source and pattern load errors (`severity === 'error'`) before running the staleness check (#3664). Previously, a guide source that failed to load (such as importing an unbuilt workspace package) left its rules out of the loaded configuration and caused `specimen pack-export` to report false staleness against the committed pack records.
