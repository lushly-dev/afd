---
"@lushly-dev/violet-elements": patch
---

Making an open `violet-snackbar` dismissible now cancels its timer. Turning dismissal off starts a fresh timeout if the snackbar has no action and its timeout is positive.
