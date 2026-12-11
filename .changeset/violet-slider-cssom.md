---
"@lushly-dev/violet-elements": patch
---

`violet-slider` sets its fill's position and its ticks through the CSSOM instead of `style` attribute bindings, so it draws its value under a content security policy that refuses inline styles, such as Loam's renderer frame (#4858).
