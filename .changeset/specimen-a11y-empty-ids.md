---
"@lushly-dev/specimen": patch
---

Refuse an empty `filter.ids` list in set-backed `a11y` runs (`readA11yFromSet`) with `SPECIMEN_NOT_FOUND` and a suggestion to pass an id or omit `filter.ids`, instead of ignoring the empty list and checking every capture in the set (#5915).
