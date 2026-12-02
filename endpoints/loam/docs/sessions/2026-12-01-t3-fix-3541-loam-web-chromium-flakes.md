# Fix Loam web Chromium merge-queue flakes (#3541)

- Date: 2026-12-01
- Area: phase 2 (documents), phase 3 (identity), phase 4 (notifications/overlays)
- Pull request: [#3740](https://github.com/lushly-dev/afd/pull/3740), on `t3/fix-3541-loam-web-chromium-flakes`, for [#3541](https://github.com/lushly-dev/afd/issues/3541) (and duplicate [#3560](https://github.com/lushly-dev/afd/issues/3560))

Reproduced and fixed the remaining Chromium merge-queue flakes tracked by #3541:

1. **`endpoints/loam/packages/chrome/src/editor/editor.ts` & `endpoints/loam/packages/web/test/browser/documents/provider-marks.test.ts` (`:322`)**:
   - **Root cause (production state-sync bug + test-wait race):** In `EditorController.#showFrame` (`editor.ts:620`), newly created `LoamEditorFrame` elements initialized `frame.dirty = tab.dirty` from the `editor-get` snapshot read earlier in `#sync`. When a returning person's parked frame finished `#leave`'s save and disposed itself from `#parking` while `#render` awaited `readTypes`, `#showFrame` missed `#parking`, created a fresh frame with `frame.dirty = true`, and mounted a clean `notes-editor` (which does not emit `loam-editor-dirty: { dirty: false }` on initial read). `#wants` then kept `tab.dirty` marked permanently, blocking `document-trash`. In addition, `provider-marks.test.ts` awaited `editorIdle(page)` (which drains `#queue`, not background `#leaving` tasks) without waiting for `lifecycleSize(page, 3)` (`#leaving`) to reach `0`.
   - **Fix:** Removed `frame.dirty = tab.dirty;` in `editor.ts` (so freshly created frames start clean while `#wants` continues to hold `tab.dirty` for any active `#leaving` or `#asking` work; an unframed agent `editor-dirty-set { dirty: true }` mark is now cleared on first render as `editor.test.ts:813` expects), added a deterministic regression test in `provider-marks.test.ts` (proven red against unmodified `editor.ts`), and added `await expect.poll(() => lifecycleSize(page, 3)).toBe(0)` before `editorIdle(page)` after returning leaves.

2. **`endpoints/loam/packages/web/test/browser/inbox.test.ts:586` (and #3560)**:
   - **Root cause (test-wait race):** `OverlayStore.open` synchronously evicts the muted sticky toast via `capVirtual(false)` and settles `waitOverlay` on the next microtask, while `AppSurfaces.#onEvent` queues five `OverlaySurfaces.read()` calls serially on `shell.apps.idle`. Reading `page.locator('loam-toast').count()` immediately after `settledCap` could observe 4 toasts before the 5th `read()` appended the 5th `<loam-toast>`.
   - **Fix:** Added `await surfacesIdle(page)` before `expect(await page.locator('loam-toast').count()).toBe(5)`, keeping the assertion exact.

3. **`endpoints/loam/packages/web/test/browser/documents/editor.test.ts` (`pagehide reload save persistence (#3399)`)**:
   - Already resolved on `main` by [#3559](https://github.com/lushly-dev/afd/pull/3559) (`887c7923d`, closing [#3556](https://github.com/lushly-dev/afd/issues/3556)); verified 45/45 runs (15 sequential + 30 parallel under load, 0 failures).
