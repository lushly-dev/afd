# Surfaces and compositions

Reader: **Author**. Loam gives every app a shared chrome, layout engine, and Violet component library so apps contribute commands and domain views instead of rebuilding navigation, dialogs, or settings screens.

See the generated [Surfaces and compositions reference](reference/surfaces.md) for the live `SURFACE_CATALOG_V1`, `COMPOSITIONS_V1`, `ICONS_V1`, and `SHELL_RESERVED_CHORDS_V1` tables, and the [Kit elements reference](reference/kit.md) for every admitted kit and worker element.

## 1. Start on the `console` composition (D48)

When you omit `[ui]` from `loam-app.toml`, Loam automatically renders your app with the **`console`** composition: a generated command picker, JSON Schema input form, and structured result viewer driven directly from `[[commands]]`.

Keep your app on the console while shaping its commands and schemas. Add custom surfaces only when a domain workflow genuinely needs richer interaction than the console provides.

## 2. Surfaces and app-switch lifecycle

Loam divides the window into named surfaces (`SURFACE_CATALOG_V1` in [reference/surfaces.md](reference/surfaces.md)). Each surface has a clear owner and switch behavior:

- **App-owned content surfaces:**
  - `main` (`ui.surfaces.main`) and `header` (`ui.surfaces.header`) are replaced when the user switches apps.
  - `sidebar` (`ui.surfaces.sidebar`) and `panel` (`ui.surfaces.panel`) are parked and restored per app.
  - `inspector` (`ui.surfaces.inspector`) clears on app switch.
  - `status` (`ui.surfaces.status`) splits ownership: the shell owns the left side, and the active app contributes right-side items that clear on switch.
- **Shell-owned chrome surfaces driven by manifest metadata:**
  - `rail` (`ui.surfaces.rail`), `palette` (`commands[].expose.palette`), `menus` (`ui.menus`), `keybindings` (`ui.surfaces.keybindings`), `documents` (`ui.documents`), `new` (`ui.new`), `project-summary` (`ui.project_summary`), `settings` (`ui.settings`), `experiments` (`ui.experiments`), `automations` (`ui.automations`), and `account` (`ui.account`).

## 3. Compositions and layout presets

Two compositions are served today (`COMPOSITIONS_V1` in [reference/surfaces.md](reference/surfaces.md)):

- **`console`:** fills `main` with the shell's generated command console.
- **`list-detail`:** pairs `sidebar` and `main` with shared responsive collapse, focus management, and keyboard navigation.

Five additional compositions (`split`, `board`, `document`, `dashboard`, `wizard`) are reserved in the catalog for future phases.

Because layout state is kernel state, both people and tests drive panes, layout presets, and surface visibility through the shell's view-state commands rather than poking DOM styles directly.

## 4. Batch review and confirmation previews (L4)

When an app proposes a batch of changes for human review under confirmation ceilings, use the shared **`loam-batch-review`** kit component together with `PREVIEW_LIMITS_V1` and `measurePreview` rather than inventing a custom confirmation dialog. Keeping batch previews within `PREVIEW_LIMITS_V1` guarantees the user can inspect every item before approving a held action.

## 5. Overlays policy

Dialogs, drawers, and popovers belong to the app session that opened them (or to the shell for global confirmations and command palette). App-owned overlays follow Loam's overlay policy:

- Open overlays through shell overlay commands, never by injecting uncoordinated `position: fixed` portals onto `document.body`.
- Overlays stay scoped to the app that opened them and clear or park cleanly when the user switches apps or leaves a preview.

## 6. Settings, experiments, notifications, and keybindings

- **Settings (`ui.settings`):** declare typed settings fields in the manifest; the shell renders the Settings UI, persists values, and scopes them cleanly.
- **Experiments (`ui.experiments`):** declare feature flags in the manifest so users and operators can toggle them from one consistent surface.
- **Notifications:** every app can emit notifications through the shell's `notification-push` command with no manifest grant required — never declare a `notifications` grant (`GRANT_UNKNOWN`), and do not build custom toast containers.
- **Keybindings (`ui.surfaces.keybindings`):** declare app-local chords that automatically deactivate when the user switches away. Never claim any chord in `SHELL_RESERVED_CHORDS_V1` (`Mod+K`, `Mod+B`, `Mod+Alt+B`, `Mod+J`, `Mod+Alt+A`, `F6`, `Shift+F6`, `Mod+S`, `Mod+Alt+P`) — `loam app check` refuses collisions.

## 7. Violet tokens, icons, and accessibility

All Loam chrome and native app UI is built on **Violet** design tokens (`--violet-*`, for example `--violet-color-surface-page`) and FAST-AF web components (`violet-*` and `loam-*` elements listed in [Kit elements reference](reference/kit.md)):

- Never hard-code hex colors, pixel spacing, or font stacks in native or view styles; use Violet semantic tokens (`loam-design` skill and `lint:tokens`).
- Support light, dark, and high-contrast themes without app-specific theme branches.
- Prefer built-in system icons (`ICONS_V1` in [reference/surfaces.md](reference/surfaces.md)) where they fit.
- Every interactive surface must preserve keyboard navigation, visible focus rings, and zero axe accessibility violations (verified against Specimen and browser accessibility suites).
