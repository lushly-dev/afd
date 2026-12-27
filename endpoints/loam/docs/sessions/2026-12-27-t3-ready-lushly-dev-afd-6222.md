# An app that owns the open tab moves nothing after the person moves on (#6222)

- Date: 2026-12-27
- Area: phase 2, documents
- Pull request: on `t3/ready-lushly-dev-afd-6222`, closes [#6222](https://github.com/lushly-dev/afd/issues/6222)

An app may open a document only while it is active or owns the editor's active tab. In `editor-commands.ts`,
`document-open` checked the active project and app, then waited on `owner()`, which reads the active tab's document
record from the store. If the person switched project, opened another app, or activated another tab during that read,
`owner()` still resolved to the old tab's owner and `document-open` pulled the person back.

`ownerAndType(onMove?)` now re-checks after its store read when `document-open` passes `onMove`, confirming that main
still shows the same active scope and the same active tab (both tab id and document id), and returning `null` after
calling `onMove()` if not. Other callers (`owner()` for overlays/`shell-open`/`declare`, and `settle()`) omit `onMove`
and keep their existing behavior on same-app tab switches. `document-open` uses `onMove` to mark only the post-wait
`DOCUMENT_OPEN_NOT_ACTIVE` refusal with `PAGE_DECIDED` (passed via `DOCUMENT_KIT.pageDecided` so `late-editor` keeps
its type-only imports), so sequential replay answers the refusal from its entry even when the person moved to another
tab or surface of the same app.

`late-editor` started at 18,211 of 18,300 bytes. Using `tabWith('group', ID_JSON, true)` on `editor-move` (matching
`close`, `pin` and `select`) and returning early in `ownerAndType()` when no tab is shown keeps `late-editor` at 18,298
of 18,300 bytes with no ceiling raise (`late` is 222,443 of 230,000 bytes after syncing with `main`).

Verified on 2026-12-27 by six new cases in `kernel/src/identity/screen-moves.test.ts` (project switch, app switch,
activating another app's tab plus non-raced refusal check, moving to another surface of the same app, `modal-open`
during a same-app tab switch, and the unchanged-screen control) and one case in
`kernel/src/documents/editor-commands.test.ts` (`settle` keeping overlays during a same-app tab switch).
