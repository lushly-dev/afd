---
"@lushly-dev/violet-elements": patch
---

`violet-tree` keeps a visible item in the Tab order when code closes the branch holding the active item, moving `tabindex="0"` to the closed branch (or nearest visible ancestor) instead of leaving it on a hidden child (#6725). Arrow Right and Arrow Left on a disabled branch no longer change `expanded` or emit `expanded-change`, while still navigating into an already-open disabled branch's first child and back to its parent.
