# 2026-12-27 — Loam document menus (#6136, D245–D249)

- Area: every other area
- Issue: [#6136](https://github.com/lushly-dev/afd/issues/6136) (standalone step under [#3396](https://github.com/lushly-dev/afd/issues/3396))
- Specification: [menus/spec.md](../menus/spec.md)

## What changed

- **Manifest v6 (`@lushly-dev/loam-manifest`, Rust mirror):** added `app-manifest.v6.json`
  with `ui.menus` (max 5 per place, `place = "document"`, optional `label`, `types`, `when`)
  plus the connected-document keys carried forward from v5 (`list`, `open`, `create`, `rename`,
  `remove`, `restore`, `kinds`), `VERSION_SIX_KEYS`, `SHELL_DOMAINS_V3` adding `menu`,
  `needsInputBeyondDocument` in `src/needs-input.ts` and `src/core-rules.ts`, refusal codes
  (`MANIFEST_MENU_LIMIT`, `MANIFEST_MENU_NOT_INSTANCE`, `MANIFEST_MENU_TYPE_UNKNOWN`), profile
  cases (M-25), and the Rust mirror in `packages/desktop/src-tauri/src/plugin_validate.rs` and
  `plugin_validate_ui.rs`.
- **Kernel (`@lushly-dev/loam-kernel`, `@lushly-dev/loam-sdk`):** added `menu-list` and
  `menu-run` in lazy chunk `late-menus` (`src/late/menu-commands.ts`), `MENU_ENTRY_UNAVAILABLE`,
  `menu-run` in `HUMAN_COMMANDS`, `JOURNAL_WRAPPERS`, `LATE_WRAPPED_COMMANDS`, and `#5933` replay
  check tracking, `menu-list` per-caller journaled beside `notification-list`, `menu-` in
  `AT_CALL_SCOPE`, and `menu` category omitted from MCP.
- **Checklist (`@lushly-dev/loam-app-checklist`):** bumped to manifest version 6, added
  `checklist-items-mark` and `checklist-reset` ("Untick every item") with `[[ui.menus]]`, and
  enabled `act-on-a-document-from-its-row.scenario.yaml` in `scenarios.test.ts`.
- **Chrome (`@lushly-dev/loam-chrome`):** added the `From <app>` group after one separator in
  both the documents-tree row menu (`panel-menu.ts`) and the editor tab menu (`tab-menu.ts`,
  `editor-group.ts`, `editor.ts`) without adding a second menu, preserving D262 and D265 shell
  items in place. Per the 2026-12-28 staff decision following #6192, the row menu stays open when
  its row is trashed or collapsed into a folder while refusing stale app entries with
  `MENU_ENTRY_UNAVAILABLE`, and the editor tab menu closes when its tab closes (M-22). Moved the
  shared `popover="auto"` context-menu helpers to `elements/context-menu.ts` so first paint and
  `editor` stay under their existing ceilings.
- **Web build, tests and docs (`@lushly-dev/loam-web`, docs):** added `late-menus` to
  `vite.config.ts` and `lateMenusMinified` (`3,507` B of `3,600` B ceiling, D161 amendment in
  `2-scope-projects/spec.md#24-the-budget-and-the-rule`; post-#6397 `appsMinified` `461,380` B
  of `529,740` B, unchanged ceiling), added Chromium tests (`documents/menus.test.ts`), axe
  checks (`documents/accessibility.test.ts`), Specimen captures (`documents-tree-menu-entries`,
  `editor-tab-menu-entries`), regenerated guide references, and updated `architecture.md`,
  `menus/spec.md`, `design.md`, and `STATUS.md`.
