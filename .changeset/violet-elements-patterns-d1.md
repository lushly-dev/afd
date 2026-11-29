---
"@lushly-dev/violet-elements": minor
"@lushly-dev/specimen": patch
---

Author the first `violet-elements` patterns (`select`, `field`, and `dialog.modal`) with portable gates, link them from component guides while keeping API-specific guidance intact, add play-free setup stories, and rebuild the format 2 component pack (#2826).

Fix `specimen-host` role target resolution for top-layer modal `<dialog>` elements when `showModal()` marks `#specimen-root` inert in Blink's AXTree, bound `TARGET_NOT_FOUND` retry polling within remaining expectation timeouts, and keep `layout` checks on viewport-anchored modal dialogs instead of climbing to `0x0` shadow hosts.
