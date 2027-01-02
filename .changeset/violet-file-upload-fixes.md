---
"@lushly-dev/violet-elements": minor
---

Fix `violet-file-upload` so re-selecting a kept file clears prior refusal errors without re-emitting `change`, changing or removing `name` updates `FormData` (via `VioletFileUpload.nameChanged`), and disabling the field (directly or via an ancestor `fieldset`) disables remove buttons and blocks file removal (#6722).
