---
"@lushly-dev/violet-elements": patch
---

Combobox announces a close by focus moving once (#4576). When a script or assistive technology moved focus out of an open combobox holding text no option matched, it emitted `change` with that text and then `input` and `change` with the text it put back; it now emits only the pair for the text it puts back, as Tab and a press outside do. Focus leaving for no element, which keeps the list open, still commits the typed text. Options changing while the list is closed no longer swallow the `change` of a person's uncommitted edit.
