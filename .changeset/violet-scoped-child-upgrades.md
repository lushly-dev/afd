---
"@lushly-dev/violet-elements": patch
---

A select, combobox, listbox, radio group or tab list defined in a scoped registry with `define<Class>(registry)` now upgrades its light-DOM children from that registry (#4280). Inserted markup upgrades in tree order, so these hosts upgrade their options, radios, tabs and panels early when they connect (#1172), and they did that through the global registry. That gave a child the global class, or no class at all for a tag defined only in the scoped registry or for a native scoped root. In a scoped root the select lost its selected option, the radio group did not pass its `disabled` to its radios, and the tab list threw `syncPresentation is not a function`. The hosts now use the element's own registry, then its root's (including the scoped registry polyfill's `registry`), then the global one.
