---
"@lushly-dev/violet-elements": patch
---

Fix six issues in `<violet-color-picker>` and `<violet-color-swatch>` (#6741):

- Keep HSL channel slider positions when adjusting sliders instead of recomputing them from the rounded hex value, so single-step Hue adjustments on dark/muted colors (`#181b1a`, `#2c5e4b`), Hue `360`, and Lightness extremes (`0`/`100`) do not jump back or drop the chosen hue.
- Guard `normalizeHexColor` against `null`/`undefined` and normalize removed `value` attributes to `""` so `removeAttribute("value")` enters the empty state on `<violet-color-picker>` and `<violet-color-swatch>` without throwing or leaving `value` as `null`.
- Reject non-hex values (such as `"red"`) in `<violet-color-picker>` with `badInput` validity, omit them from form submission, and show `"No color selected"` in the panel header.
- Revert an invalid hex entry after a 6-digit preview (such as `#2c5e4b80`) back to the last committed color on blur or dismiss and emit `input` with the restored value.
- Pass the trigger button as the `ElementInternals.setValidity` anchor so failed form submission focuses the trigger reliably across browsers (including WebKit).
- Layer the selected swatch color above the empty-state checkerboard in `<violet-color-swatch>` so chosen colors paint solidly without a faint pattern.
