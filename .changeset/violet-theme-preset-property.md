---
"@lushly-dev/violet-elements": patch
---

Fix `<violet-theme>` so changing or clearing the `preset` property updates `data-violet-theme` to the new preset (or the active default preset when cleared) instead of leaving it on the previously reflected attribute value (#6793).
