---
"@lushly-dev/violet-elements": patch
---

Fix `violet-tabs` to follow runtime changes to a child tab's `disabled` state (updating `aria-disabled`, falling back quietly to the first enabled tab when the active tab is disabled, and preserving focus) and to slot and pair tabs and panels added later without a `slot` attribute.
