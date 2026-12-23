---
"@lushly-dev/violet-elements": minor
---

Some code written for `0.2.0-preview.8` works again. Each old form sits beside the current one, is deprecated, and goes in Violet 1.0 (#5615):

- **accordion and accordion-item:** `handleToggleRequest(event)` is back on the accordion, which again carries out a `toggle-request` that your code dispatches on an item. The item's `change` also carries `item`, so a listener that reads `detail.item` still works. In new code set the item's `expanded`, and read `event.target`.
- **tabs:** `activeidChanged(previous, next)` accepts both ids again, in calls and in subclasses. It does not read them.

These differences from `0.2.0-preview.8` stay. What old code should do instead:

- **An accordion item sends no `toggle-request`.** It toggles itself on a press, in a `violet-accordion` or not, and then sends `change`. A press no longer reaches `handleToggleRequest`, so an override of it does not see presses. Listen for `change`, read `detail.expanded`, and remove code that sets `expanded` in answer. A listener can no longer keep an item shut by stopping the event; set the item's `disabled` instead.
- **Accordion `change`** comes from the item, not the accordion. In single mode each item that collapses sends its own too, before the pressed item's reaches the accordion. To act only on the item that opened, check `detail.expanded`.
- **Tabs `change`** carries `{ activeid }`, not the tab element, and fires only for a person's click or key: not at startup, when a script sets `activeid`, or when code calls `activeidChanged`. Read the tab from `event.target.activetab`, and after setting `activeid` run your own code there.
- **The color-picker's `swatchSize`** returns `"sm"`, `"md"` or `"lg"`. For `"compact"`, `"natural"` or `"comfortable"`, read `density`.
