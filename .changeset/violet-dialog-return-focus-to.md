---
"@lushly-dev/violet-elements": minor
---

`violet-dialog` and `violet-confirm-dialog` take a `returnFocusTo` property: the element focus goes to on close in place of the one that had focus when it opened ([#3976](https://github.com/lushly-dev/afd/issues/3976)). A host that opens after an asynchronous read, when focus may already have left the control the person pressed, names that control before opening and focus returns straight to it, with no stop on the intermediate control. A disconnected element falls back to the recorded one.

`violet-dialog` also no longer takes focus back when it closes while focus is already on another control outside it, such as the control whose click dismissed a non-modal dialog, and it ignores a `close` event left over from an opening that `hide()` then `show()` replaced in one task. Focus now moves before `open-change` on every close, so a listener that moves focus elsewhere wins. An opening that `hide()` then `show()` replace in one task reports no `open-change` close, since the dialog is open again when that close would arrive.

**Coming in Violet Elements 1.0** — Listeners on seven overlays will move from `open-change` to `toggle`. For all planned changes, see the [Violet Elements 1.0 migration guide](https://github.com/lushly-dev/afd/blob/main/docs/migration/violet-elements-1.md).
