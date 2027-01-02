---
"@lushly-dev/violet-elements": patch
---

Fix typeahead matching in `violet-select`, `violet-listbox`, and `violet-menu` so punctuation-only keys do not match options, multi-character typing stays on the current matching option while still cycling after a pause, plain `a`/`A` reaches typeahead in `violet-listbox`, and programmatic single-selection `value` changes update the active option (#6744).
