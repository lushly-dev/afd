# The worker kit's elements for an editing app

- Date: 2026-12-10
- Area: phase 7, builder
- Issue: [#4858](https://github.com/lushly-dev/afd/issues/4858)
- Branch: `lush/loam-kit-editing-4858`

A worker view may now draw seven more Violet elements, the ones an image editor's page needs:
`violet-dialog`, `violet-slider`, `violet-segmented-control` with `violet-segment`,
`violet-icon-button`, `violet-alert` and `violet-spinner`. No element is left out. Two of the
dialog's inputs are: its `returnFocusTo` property and `hide`'s argument, which have no attribute
or JSON form (4.2). The elements join `KIT_ELEMENT_NAMES_V1` and `WORKER_KIT_ELEMENT_NAMES_V1`
(18 Violet names), the renderer's `WORKER_KIT_TAGS` and generated allow-list, the frame's
`kit.js`, the chrome's native kit loader and the kernel's `app-kit-list`. Each attribute has a
closed type: the slider's `min`, `max` and `value` are quantities and its `step` a step; the
alert's `tone` and `announcement` and the dialog's `type` and `padding` are enums taken from
Violet's own types, which the manifest gives as `string`.

What else the elements needed:

- **Focus (4.4, T13).** Closing an open dialog or select moves focus back to what opened it, so
  `hide` and removing `open` from an open one are refused while the frame lacks focus, as `show`
  and setting `open` were. `openIn` also counts an `open` attribute on an element the kit has not
  upgraded yet.
- **A dialog's state (4.3).** Its `open-change` detail is an object, which never crosses, and the
  person can close it with Escape. The renderer adds `open` to an `open-change` payload, and the
  SDK listens for it on every dialog it makes and drops `open` from its copy of the tree when it
  reads `false`, so a resync leaves the dialog closed.
- **The slider under the frame's policy.** `violet-slider` bound `style` attributes for its fill
  and ticks, which the frame's `default-src 'none'` refuses, so it drew at 50% whatever its value.
  It now writes them through the CSSOM (a Violet patch, with its changeset).

Phase 7's specification records these in 4.2 to 4.4. The worker-views and SDK skills, and the
builder's preamble generated from them, say which element is for what and what each sends.

Review: Claude Opus 5.5 (high) and Gemini 4 Neon (high) each found the dialog's close pulling
focus into the frame. Gemini found the slider's inline styles and the builder preamble's growth.
Every finding was fixed; the pull request's findings block holds them.

Verified 2026-12-10 on shadow-1:

- `pnpm -F @lushly-dev/loam-renderer test:browser`: 99 passed in Chromium, Firefox and WebKit.
  Among them are six new tests: they draw the seven elements and drive a slider, a segment, an icon
  button and an alert's dismiss button; close a dialog with Escape (`open: false`); refuse a
  worker's close while the shell has focus and keep the shell's focus; draw the slider's fill at
  its value with its ticks; and run axe with no violation. The close and slider tests failed on the
  reviewed tree (`scripts/findings.mjs prove`). The old refusal test named `violet-dialog` as a tag
  off the list; it now names `violet-popover`.
- The SDK's two resync tests fail without the mirror change (proved). The SDK, renderer, kernel
  builder and Violet slider suites pass.
- `pnpm -F @lushly-dev/loam-web budget`: three rows over their ceilings, `bootstrap.js` 19,140
  minified (17,290), `kit.js` 40,607 gzip (36,000) and the `copilot-builder` chunks 22,452
  minified (21,020). Specification 14.25 amends them to 19,400, 41,400 and 22,820;
  `ceiling-amendments.mjs` holds their entries: the owner approved the raises on 2026-12-10
  ([#4889](https://github.com/lushly-dev/afd/pull/4889#issuecomment-7602970447)).
