# Keep focus where the person moved it and fall back cleanly when Loam right-click menus close

- Date: 2026-12-27
- Area: phase 2, scope, projects and documents
- Pull request: on `t3/ready-lushly-dev-afd-6137`, for [#6137](https://github.com/lushly-dev/afd/issues/6137)

Closing a document tab's or document tree row's `popover="auto"` context menu could steal focus
from a text field or another menu (because both components checked only `this.shadowRoot.activeElement`,
which is `null` whenever focus lives in another shadow root), or drop focus to `document.body` when the
return target was hidden or removed.

- **Shared close helper (`closeContextMenu`, `cancelContextMenu`, `focusMain` in `packages/chrome/src/elements/events.ts`, plus `focusPart` cleanup in `elements/focus.ts`):**
  Always hides an open popover before returning. On light dismiss or disconnect (`onlyIfLost: true`),
  moves focus only when `deepActiveElement(doc)` is still inside the menu or nowhere (`null`, `body`,
  `documentElement`). Tries candidates in order, verifying each is connected, visible
  (`checkVisibility({ checkVisibilityCSS: true })`), and accepts focus, then falls back to an enclosing
  top-layer modal `<dialog>` (walking composed `assignedSlot` ancestors so compact `SideDrawer` stays
  trapped), the active section's `focusHeading()`, or `focusMain(shell, main)` via `focusPart` (clearing
  `tabindex="-1"` on `Tab`, `blur`, or refused focus). Preserves a pending `openContextMenu` during
  connected light dismiss so right-clicking another tab in the same group still opens; cancels pending
  opens on explicit close or disconnect.
- **Tab and tree menus (`editor-group.ts`, `editor-actions.ts`, `editor.ts`, `editor-parts.ts`, `tree.ts`, `documents.ts`):**
  Both `LoamEditorGroup` and `LoamTree` share `closeContextMenu`. `LoamEditorGroup` closes an open menu
  when the last tab leaves, verifies `Tab` focus into a loading editor frame, and on group disconnect
  clears menu state and delegates focus to `settleFocus` (which now filters for connected, non-hidden
  groups so split-group `editor-close` focuses a remaining group's tab and `editor-move` follows the
  moved tab). `EditorController` captures focus before marking `loam-editor-area` empty. `LoamTree`
  tracks the opened row's sibling index so trashing a row falls back to the nearest sibling before the
  parent branch, prevents default `Tab` when fallback leaves the tree, and handles disconnect.
  Deduplicated `focusMain` from `editor-parts.ts` and `documents.ts` into `events.ts`.
- **Budgets:** No ceiling raised (`index` 325,945 / 333,880 B and 101,643 / 102,330 B gzip; `editor`
  42,471 / 42,620 B; `documents` 73,928 / 73,980 B vs 73,934 B baseline).
- **Not checked:** Long-press `contextmenu` with `buttons: 0` on a real touch screen remains unchecked per
  issue #6137.

Verified on 2026-12-27 on Linux with Biome lint, `pnpm check`, `@lushly-dev/loam-chrome` unit tests and
`lint:tokens`, `@lushly-dev/loam-web` `budget`, Chromium browser tests (`context-menu-focus.test.ts`
covering all 6 steps plus split-group close/move and cold/warm section switch, `split-focus.test.ts`,
`editor-close.test.ts`, `copy-reference.test.ts`, `accessibility.test.ts`, `new.test.ts`), and full
Firefox suite (`test:firefox`; WebKit runs in `loam.yml` on macOS).
