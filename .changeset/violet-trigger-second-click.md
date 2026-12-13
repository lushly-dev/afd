---
"@lushly-dev/violet-elements": patch
---

`violet-popover` and `violet-menu` now close when the trigger is clicked while open, firing one `open-change` with `{ open: false, reason: "trigger" }`. Before, the press light-dismissed the surface and the click that followed opened it again, so a mouse or touch press on the trigger left it open. The same applies to a popover's external `anchor` (#4623).
