---
"@lushly-dev/violet-elements": patch
---

Fix virtualized row-mode `violet-data-grid` body Tab stop selection to pick the first visible mounted row rather than an offscreen overscan row, avoiding unexpected scroll jumps and duplicate Tab stops on WebKit (#3758).
