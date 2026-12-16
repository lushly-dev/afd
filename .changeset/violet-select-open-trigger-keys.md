---
"@lushly-dev/violet-elements": patch
---

`<violet-select>` now delegates trigger keyboard input while the popup is open before focus moves to the listbox, and prevents default on `Enter` and `Space` when no option is enabled so the trigger button does not toggle the popup closed (#5224).
