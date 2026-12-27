---
"@lushly-dev/violet-elements": patch
---

`violet-data-grid` no longer lets the second press of a double-click on an editable `select` cell open the browser's native dropdown list over the newly opened editor. A single click still opens the `select` editor, one Escape closes it even after a double-click, and a later separate click still opens the native list (#6050).
