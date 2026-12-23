---
"@lushly-dev/violet-elements": minor
---

Combobox listeners written for `0.2.0-preview.8` get `selectedValue` again (#5616): where `input` and `change` carry `selectedOptionValue`, they also carry `selectedValue` with the same value. It is deprecated and goes in Violet 1.0 (#5130); read `selectedOptionValue` instead.

In pagination, carousel, combobox and file-upload, these differences from `0.2.0-preview.8`'s events remain. The entries for the component state contract (#4223 to #4226) cover the other components. Change old code as follows:

- **pagination:** `page-change` is gone. Listen for `change`, whose detail is the same `{ page }`.
- **carousel:** `slide-change` is gone. Listen for `change`, read `detail.activeIndex`, and take the slide from the carousel's children (`carousel.children[detail.activeIndex]`).
- **carousel:** `change` comes once where a person's scroll ends, not for each slide it passes. It does not come when a script assigns `activeIndex`, or when removing slides or changing `slidesPerView` moves it. Read `activeIndex` after you do any of these.
- **file-upload:** `remove` no longer carries `files`. Read `detail.files` from the `input` or `change` that follows, or the element's `files`.
- **file-upload:** `clearFiles()` with no file chosen emits nothing, and neither does setting, picking or dropping only files already in the list. `files` is unchanged, so there is nothing to update.
- **combobox, choosing:** a new choice emits `input` then `change`, not `change` alone, so do the work in only one of them. Choosing the option already chosen, with its text shown, emits nothing.
- **combobox, typing:** `input` and `change` for new text alone carry only `{ value }`; read the choice from the element's `selectedOptionValue`. The keystroke that drops the chosen option emits `change` as well as `input`, before the person has finished typing. If you save on `change`, expect one with `selectedOptionValue` `""` there. Committing text that has not changed emits nothing.
- **combobox, closing:** Escape, Tab, Alt+ArrowUp, a press outside or focus leaving emits `input` and `change` with `{ value }` when it puts back the chosen label or clears unmatched text. Escape used to emit nothing.
- **combobox, from script:** assigning `selectedOptionValue` also changes the text shown, to the option's label or to nothing. Do not set `value` as well.
