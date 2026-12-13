---
"@lushly-dev/violet-elements": patch
---

`violet-range-slider` sets its fill positions and ticks through the CSSOM instead of `style` attribute bindings, so it draws its values and ticks under a content security policy that refuses inline styles (#4884).
