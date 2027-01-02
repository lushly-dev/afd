---
"@lushly-dev/violet-elements": patch
---

Close the open calendar popup when `<violet-date-picker>` or `<violet-date-range-picker>` is disabled (including via an ancestor `<fieldset disabled>` for `<violet-date-picker>`), propagate disabled state to the nested `<violet-calendar>`, and ignore date picks while disabled (#6737).
