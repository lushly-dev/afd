# Keep right-click menus open after button release on macOS and Linux

- Date: 2026-12-26
- Area: phase 2, scope, projects and documents
- Pull request: on `t3/ready-lushly-dev-afd-5789`, for [#5789](https://github.com/lushly-dev/afd/issues/5789)

On macOS and Linux, `contextmenu` fires while the pointer button is still down, before `pointerup`.
Both `loam-editor-group` (document tab menu) and `loam-tree` (documents tree row menu) called
`showPopover()` synchronously on a `popover="auto"` menu during `contextmenu`, so WebKit and Firefox
light-dismissed the menu on the `pointerup` that followed.

- **Shared helper (`openContextMenu` in `packages/chrome/src/elements/events.ts`):** When
  `contextmenu` fires with `event.buttons !== 0`, waits for `pointerup` on `window` and yields one
  task via `MessageChannel` (past Chromium's post-dispatch light-dismiss for primary-button
  Ctrl+click) before anchoring and opening the popover — tied to button release with no fixed delay.
  Windows right-click (`buttons === 0`), Shift+F10, ContextMenu, and the More button still open
  synchronously. Uses a shared `{ capture: true }` options object for Node 22/24/26 compatibility,
  cancels cleanly on Escape, `blur`, `pointercancel`, `pointerdown`, disconnect, or a newer open,
  and tracks the previous anchor with a `WeakRef` so detached rows/tabs are not retained.
- **Tab and tree menus (`editor-group.ts`, `tree.ts`):** Both share `openContextMenu`. `editor-group`
  captures `#returnTo` at `contextmenu` (preserving the prior return target if focus is already
  inside `.menu`) and `tree` sets `aria-label` synchronously before focus enters the first item.
- **Budgets:** Kept in first paint's `elements/events.ts` so the lazy `editor` and `documents` chunks
  share it without exceeding ceilings (`index` 325,316 B / 101,165 B gzip vs 333,880 / 102,330;
  `editor` 42,537 B vs 42,620; `documents` 73,833 B vs 73,980; no ceiling raised).

Verified on 2026-12-26 on Linux with `pnpm check`, `@lushly-dev/loam-chrome` unit tests on Node 22,
24, and 26, `@lushly-dev/loam-web` `budget`, `test:firefox`, `test:webkit` (`context-menu.test.ts`),
and Chromium document suites (`editor.test.ts`, `new.test.ts`).
