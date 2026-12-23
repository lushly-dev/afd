---
"@lushly-dev/violet-elements": minor
---

Navigation and disclosure now meet the component state contract (Controls phase C4, #4225). Their guide files declare their state, and Specimen's `component-state@1` holds them at `"error"`: tabs, pagination, carousel, accordion-item, tree, reasoning-block and tool-result-card. Accordion, option, option-group, segment and tree-item declare `stateless`. Pagination and carousel gain guide files. Values set from script are now quiet, and these events change:

- **tabs:** `change` carries `{ activeid }`, not the tab element; read the tab from the tabs' `activetab` (`event.target.activetab`). It fires only for a person's click or key that activates another tab, no longer when `activeid` is assigned or once at startup. If you relied on it after assigning `activeid`, act where you assign it.
- **pagination:** `page-change` is removed; listen for `change`, which now carries `{ page }`. Assigning `page` emits nothing, as before; `goToPage()`, `goPrevious()` and `goNext()` act as a person and emit `change`.
- **carousel:** `slide-change` is removed; listen for `change`, which now carries `{ activeIndex }` (read the slide from the carousel's children). It fires for a person's scroll, key or press and for `goTo()`, `next()` and `previous()`, once per move: a person's scroll is announced where it ends, no longer for each slide a scroll passes, and no longer when `activeIndex` is assigned.
- **accordion-item:** `toggle-request` is removed; listen for `change`. The item toggles itself on a person's press and emits `change` with `{ expanded, item }`, where `item` is deprecated; in a single-expand accordion, each item the press collapsed emits its own `change` too. Assigning `expanded` emits nothing.
- **accordion:** its own `change` (`{ item, expanded }`) is removed; listen for `change` on the accordion, which its items' events still reach with the same detail. Read the item from `event.target`, as `detail.item` is deprecated.
- **tree:** selecting the selected item again emits no `change`. A new `activate` event (`{ itemValue, itemId }`, not composed) follows every pick by click, Enter or Space, the selected item included: listen for it to act on a choice, as Loam's tree now does. The items' `select-request` and `toggle-request` stop at the tree's slot, so they no longer leave the tree.
- **reasoning-block and tool-result-card:** a person's press of the toggle now emits `change` with `{ expanded }`. Assigning `expanded` or calling `toggleExpanded()` emits nothing.
