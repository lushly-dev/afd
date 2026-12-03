---
"@lushly-dev/specimen": patch
---

`specimen-pattern-save` handles copies made of custom elements (#2827). A copy records `pack.themeStylesheet` when it holds a custom element, not only when its own styles name an external token, since the element's shadow styles read the theme. The remount no longer compares the place of a part that has no box (a slot, a closed dialog), which reported `box 0x0 became 0x0` and left a faithful copy a `draft`.
