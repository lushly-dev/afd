---
"@lushly-dev/violet-elements": patch
---

Fix three Violet data grid editor bugs: stop search `input` events from propagating out of `violet-data-grid-pill-select`, emit `query-change` with an empty query when `violet-data-grid-reference-picker` closes with a search active, and limit `violet-data-grid-rating` click handling to its own star elements.
