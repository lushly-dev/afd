---
"@lushly-dev/violet-elements": minor
---

Fields and toggles now meet the component state contract (Controls phase C2, #4223). Their guide files declare their state, and Specimen's `component-state@1` holds them at `"error"`: text-field, text-area, time-picker, chat-composer, slider, range-slider, radio, checkbox, switch, radio-group and segmented-control. Range-slider and color-picker join the shared `form.participation` rule. These events change:

- **checkbox and switch:** the inner input's native `input` no longer leaves the host with no detail. The host now emits its own `input` with `{ checked }` before `change`. A listener on `input` now gets `event.detail.checked`; one that read `event.target.checked` still works.
- **radio-group:** a radio's own `change` (`{ checked, value }`) now stops inside the group, so a listener on the group hears only the group's `change` (`{ value }`). If you listened on the group for the radio's event, listen on the radio instead. Assigning `value = ""` from script now clears every radio and the form entry, where it used to fall back to the radio last checked.
- **segmented-control:** `change` now carries `{ value }`. A segment's `select-request` and `disabled-change` now stop inside the control. If you listened on the control for those, listen on the segment instead.
- **slider and range-slider:** a pointer press, drag or release that leaves the value as it was no longer emits `input` or `change`, and `change` now fires only to commit an edit that an `input` announced, as a native range input does. A thumb held against the other one no longer emits `input` as it is dragged.
- **chat-composer:** emits `input` with `{ value }` on each edit, and again with `{ value: "" }` when submitting clears the message. The inner text area's own `input` and `change` no longer leave the composer, so each edit is announced once, by the composer.
