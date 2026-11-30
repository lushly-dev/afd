---
"@lushly-dev/violet-elements": minor
---

Three presentational result-state elements, each taking plain properties and knowing nothing about commands ([#2273](https://github.com/lushly-dev/afd/issues/2273)):

- `violet-error-notice`: a failure's message and recovery suggestion in an assertive `violet-alert`, with an optional retry button (`retryable`, `retry-label`, `busy`) that fires `retry`.
- `violet-confirm-dialog`: a modal alertdialog on `violet-dialog` that focuses Cancel, cancels on Escape, fires `confirm` and `cancel`, and shows `busy` and `error-message` while the action runs.
- `violet-collection-state`: the loading, ready, empty and error states of a list or search region, keeping empty (plain text) distinct from failure (an alert).

Each passes the portable gates of its `afd-defaults@1.0.0` pattern (`error-recovery`, `destructive-confirm`, `collection-states`), which the package's Specimen configuration now loads.
