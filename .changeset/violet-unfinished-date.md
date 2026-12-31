---
"@lushly-dev/violet-elements": patch
---

Forms now reject unfinished dates in `violet-date-picker` and `violet-text-field type="date"`, and unfinished times in `violet-time-picker`. Previously, forms could submit these entries as empty. Check `validity.badInput` to distinguish them from a cleared field. Editing a segment can change validity without firing `input` or `change` when the value stays empty.
