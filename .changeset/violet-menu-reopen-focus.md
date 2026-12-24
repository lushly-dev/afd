---
"@lushly-dev/violet-elements": patch
---

`violet-menu` now moves focus to its first item when it is opened again straight after closing. Before, on a busy page, choosing an item and pressing Enter on the trigger could open the menu but leave focus on the trigger, and the arrow keys and type-ahead carried on from where the last opening left off (#5676).
