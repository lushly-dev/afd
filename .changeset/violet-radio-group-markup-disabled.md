---
"@lushly-dev/violet-elements": patch
---

`violet-radio-group` now upgrades child radios and forwards the group's disabled state before resolving selection, tab stops, and the reset default, keeping authored markup values and checked radios and restoring keyboard reachability after disabling and re-enabling an enclosing fieldset.
