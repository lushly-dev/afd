---
"@lushly-dev/violet-elements": patch
---

Fix five bugs in `<violet-listbox>` (#6742):

- Ignore option clicks (`request-select`) when the listbox is disabled, changing nothing and emitting no events.
- Allow `a` and `A` to participate in type-ahead while preserving `Ctrl+A` / `Cmd+A` select-all in multiple mode.
- Preserve `selectedValues` set before options arrive in multiple mode and apply them once matching options connect.
- Watch light-DOM option and group mutations so options added inside `<violet-option-group>` are selected when they match the value and disabling the active option or its group moves the highlight to an enabled option.
