---
"@lushly-dev/violet-elements": patch
---

`violet-tree` selects the item its `value` names when the value is there before the item (#5602). A `value` in markup selected nothing and was cleared, because it was read before the items were. A value that matches no item is now kept, and selects its item when that item is added, at the root or in a branch. It also stays when its item is removed, where it used to become empty; an item added with `selected` takes over from a value that matches nothing. A `value` that names a disabled item selects it, as in `violet-radio-group`, where it used to be cleared; a person still cannot pick one. Items added to or removed from a branch now update the tree's levels, positions and selection by themselves, so a script no longer needs to call `handleSlotChange()` after them.
