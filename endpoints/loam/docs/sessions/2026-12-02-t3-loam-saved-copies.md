# Loam's first patterns and saved copies

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3891](https://github.com/lushly-dev/afd/pull/3891), on `t3/loam-saved-copies`

Patterns step D2 ([#2827](https://github.com/lushly-dev/afd/issues/2827), epic
[#3712](https://github.com/lushly-dev/afd/issues/3712)). Loam is the first consumer of Specimen's
saved copies:

- **Patterns:** `side-part`, `status-bar` and `app-notice`, in
  `packages/chrome/specimens/patterns/`. They encode the component checklist's rules on role, name,
  keyboard focus, target size and fit as `keep` statements, each with a gate.
- **Copies:** `side-part/sidebar-empty`, `side-part/inspector-empty`, `status-bar/with-action` and
  `app-notice/embedded`, each `complete`: mounted alone, it is the same as in its fixture. Three new
  fixtures were made for them (`SidebarEmpty`, `InspectorEmpty`, `StatusbarAction`), and `NoticeEmbedded`
  now narrows with its viewport, which its narrow gate asked for.
- **Configuration:** `specimen.config.json` names `pack.dependencies`, `pack.localElements` and
  `pack.themeStylesheet`. `custom-elements.json` declares the seven `loam-*` elements the copies use.
  The pack is committed in `packages/chrome/pack/`.
- **Registration:** a remount loads a fixture's module and never runs its `render`, where the fixtures
  register their elements, so `registerForCopies()` registers them as the module loads.

How to refresh them is in
[design.md](../design.md#patterns-and-saved-copies).

Verified on 2026-12-02 (Node 26, macOS): `packages/web/test/browser/patterns.test.ts`, 5 tests in
Chromium: every `keep` gated and every gate passing on fixtures and copies; six broken fixtures (a
button Tab cannot reach, a wrong name, a target under 24 px, an overflowing bar) each failing its own
gate and no other; the manifest's attributes
and slots against the registered elements; criterion 6 (each copy saved again is `complete` with the
same revision, and the pack builds again to the committed one); criterion 5 (an attribute added to
`loam-empty-state` names the two copies that use it and no other, and saving and packing again clears
the list with no revision changed). The release build of `umbel-first-party`, with
`UMBEL_COMPONENTS_LIBRARIES` naming Loam's specimens, served `loam/side-part` with both copies, and
`components-check` read a marker as `current` and a changed one as `differs`.

What is left:

- A layout expectation measures the nearest custom element's host, so two rules cannot be gated for a side
  part: that its close button, in the shadow root, is at least 24 px, and that nothing is cut off inside
  it, where an inner box hides the overflow. No test measures that button; its styles take
  `size.target.natural`, which the theme's tests hold at 24 px or more.
- The manifest is written by hand. Its attributes and slots are tested; its events are not.
- `components-check` calls every `loam-*` tag unknown when Loam's pack is served, because the pack lists
  no component ([#3890](https://github.com/lushly-dev/afd/issues/3890)). Nothing serves the pack by default.
