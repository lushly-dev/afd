---
"@lushly-dev/violet-elements": minor
---

Declare chooser popup `open` as a `view` `lifecycle: true` state entry across `violet-select`, `violet-combobox`, `violet-color-picker`, `violet-date-picker` and `violet-date-range-picker` (#4978). Each popup's `open` property is settable from script and echoes `open-change` with `{ open }` and no `reason`; a person's action carries its `reason` in the detail.

- **violet-color-picker:** `open` is now settable from script (`openChanged`) and emits `open-change` with `reason` `"trigger"` or `"light-dismiss"` for a person's change, and no `reason` for `open = …`, `toggleOpen()` or `close()`.
- **violet-select:** gains `open-change` with `reason` `"trigger"`, `"keyboard"`, `"selection"` (including `selectValue()`) or `"light-dismiss"` for a person's change, and no `reason` for `open = …`, `show()` or `hide()`.
- **violet-combobox:** gains `open-change` with `reason` `"trigger"`, `"input"`, `"keyboard"`, `"selection"` (including `selectValue()`) or `"light-dismiss"` for a person's change, and no `reason` for `open = …`, `show()` or `hide()`.
- **violet-date-picker and violet-date-range-picker:** `open-change` now carries `reason` `"trigger"`, `"keyboard"`, `"selection"` or `"light-dismiss"` for a person's change, while `open = …`, `show()`, `hide()` and `toggleOpen()` echo without a `reason`.
