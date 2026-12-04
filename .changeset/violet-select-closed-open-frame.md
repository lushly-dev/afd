---
"@lushly-dev/violet-elements": patch
---

`violet-select` no longer moves focus to its listbox, or repositions its panel, from the frame queued on opening when the select has closed before that frame runs, so a fast Escape or a scripted close keeps focus on the trigger (#3768).
