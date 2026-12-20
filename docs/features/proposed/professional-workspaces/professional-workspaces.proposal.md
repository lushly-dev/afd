---
status: proposed
author: Jason Falk
created: 2026-12-19
---

# Professional Workspaces in AFD

**Trial result.** The [two Specimen examples and evaluation](../../../../packages/examples/professional-workspaces/README.md) demonstrate precise editing with Violet controls. Keep the pattern and its small binding local to the examples. A supported kit still needs evidence from two independently maintained applications. The proposal remains open for that decision.

## What a person should be able to do

An illustrator drags Opacity while watching the canvas, types 62% for a precise result and can undo each completed edit once. A sound editor adjusts Gain by ear and types −3.5 dB. Both need a legible value, a reachable control and a predictable way out of an unfinished edit. Neither should need a new kind of slider.

Today a tool author can put a slider beside a number field. The harder work is keeping them in sync, fitting the row in a narrow inspector, and preventing a preview or a second event on blur from creating another edit. Repeating that work in every app invites inconsistent keyboard behavior and brittle styling. Adding inspector options to every field spreads that complexity to everyone who builds a form.

**Professional Workspaces** is a candidate for the first of several independently usable Violet kits. Its job is to help people work repeatedly in a constrained space while keeping context, focus and precise control. A person building a simple settings page keeps the same button, imports, defaults and documentation.

## Redesigning an existing app

Start with a workflow people already use. Keep its commands, data and undo behavior stable throughout the redesign.

1. **Prototype in plain JavaScript.** Rebuild one representative screen with native HTML and CSS. Explore the layout and interactions without restricting the design to today's component catalog. Save a working reference and a short task that exposes why the change helps.
2. **Inventory the result.** For each interaction record what the person needs, which controls and states deliver it, and how to tell whether it works. Include keyboard use, focus, compact layouts and recovery from errors.
3. **Map it to AFD.** Check Violet's public APIs and examples. Use an existing component directly when it fits. Adjust the design to an existing convention when the task still works just as well. Try composing controls before calling something a gap.
4. **Test the remaining gaps in Specimen.** Compare the reference and the closest Violet solution on the same task. Record the first observable difference that matters. Classify it using the table below. Keep application-specific work local.
5. **Convert the screen.** Replace the prototype controls with the chosen components and patterns, then repeat the task in the app. Check the same command results, keyboard path and undo history. Retire the prototype once the converted screen matches the useful behavior.

For example, a custom mute button may need only Violet's pressed state and a clearer label. An exact gain field beside a slider can still need shared edit handling. The first changes the design to fit an existing control. The second gives the trial a concrete problem to solve.

## Where a feature belongs

| When the need is… | Start here | Example |
| --- | --- | --- |
| Inherent to one control in any context | Violet Elements | A button exposes its pressed state to assistive technology. A slider exposes a meaningful value and works from the keyboard. |
| Arrangement or styling of existing controls | A documented pattern with a working example | Align labels and tabular readouts, group actions, or stack rows when an inspector narrows. No new tag. |
| Repeated coordination between controls | An optional kit | A slider and exact field represent one property. A later toolbar might manage focus and overflow. |
| Specific to a product or its data | The app, or a private extension shared by its tools | Which tracks are soloed, how a waveform is drawn, a team's delivery rules, or which command changes the document. |

Prefer public slots, tokens, parts and events. Use a small controller when the app already owns the markup. Introduce a composite element when it must own structure to keep focus, labeling or lifecycle correct. Avoid a second family of “professional” buttons, fields and sliders that forwards every base property. Extend a base class only after demonstrating why composition fails and how the inherited contract stays intact.

A missing public hook can justify a **separate** base proposal. Show an ordinary use outside the kit, preserve existing defaults, and test it without installing the kit. Keep accessibility fixes in the base. Never require a kit to get a working keyboard or an accessible name. Existing [Violet Elements](../../../../foundations/fast-af/packages/violet-elements/README.md) composites such as the data grid keep their current homes.

## A family of kits

Think about a monitoring dashboard. Its chart and legend work on a plain page. A user opens a compact side panel to adjust the alert threshold. The panel can also appear in an image editor with no charting code.

| Consumer | Chooses | Remains independent of |
| --- | --- | --- |
| A settings page | Violet Elements | Every extension kit |
| An editor | Professional Workspaces | Chart rendering and chart dependencies |
| A report | A future Data Visualization kit with charts, legends and accessible data alternatives | Inspectors, split panes and editor keyboard conventions |
| A dashboard | Both, bound to the same threshold by the app | Any requirement for one kit to import the other |

A kit is a supported collection of patterns and, where needed, behavior. A **pack** in [Specimen](../../../../foundations/specimen/docs/pack-format.md) already means discoverable component and pattern metadata. A kit can publish a pack. Loam's `KitV1` is a host API with its own allowlist. Installing UI code and loading guidance are independent choices.

Give each kit a short charter, a maintainer, supported foundation versions, documented public entry points, examples and tests. Admit a kit when two distinct uses need the same interaction and an existing kit would gain unrelated dependencies or concepts. A useful pattern alone can ship as guidance. If two kits need the same behavior, test whether it belongs in a narrowly shared dependency or an existing primitive before creating another package. The consuming app can always compose two peers.

### Choosing how to ship

A kit describes a related set of capabilities. It need not map one-to-one to an npm package.

| Option | Choose it when | Cost or reason to stop |
| --- | --- | --- |
| Pattern only | Layout and public events suffice. This is the starting point. | Apps wire their own state. Check how much logic gets repeated. |
| Dedicated Violet Elements subpath | A small controller helps ordinary forms as well as editors and adds no dependencies. Try this first for shared code with broad use. | An entry such as `@lushly-dev/violet-elements/property-editor` would ship in every install. Measure those bytes, update [export checks](../../../../foundations/fast-af/packages/violet-elements/scripts/verify-package-exports.mjs) and keep it out of the root import. |
| Separate extension package | A family of specialized behaviors has substantial weight, external dependencies, a distinct owner or a different release schedule. | Budget for a new architecture entry, [release process](../../../../docs/operations/platform-releases.md), CI, compatibility tests and catalog deployment. |

### What opting in means

- **Distribution.** Trial any new runtime locally without publishing. Use individual import paths. No umbrella import. Each entry brings only its own dependencies. Use compatible peers for shared Violet and FAST runtimes, with a tested version range. Subpaths control bundled code. Package dependencies affect every install. Put a heavy chart renderer in a separate adapter or an optional peer used only by the chart entry, so installing a legend can omit it.
- **Boundaries.** In [AFD's architecture](../../../../architecture.json) Violet Elements is an integration despite its directory name. Classify a runtime kit that uses it as an integration too. Use public UI APIs only and keep it usable standalone. AFD command bindings live in separate adapters or apps. No product types, Loam dependency, global keyboard handler or theme installation in a kit.
- **Registration.** A controller or class import registers nothing. For new tags follow [Violet's entry points](../../../../foundations/fast-af/packages/violet-elements/README.md#package-entry-points). Importing `/define` registers globally and its exported function also targets a supplied registry. Keep tag names unique, define dependencies once, and test both load orders. A [Loam host](../../../../endpoints/loam/packages/chrome/src/apps/kit-loader.ts) has its own explicit list. Adding support there requires a separate host decision.
- **Discovery.** Export a preview composition pattern in a Specimen v2 pattern-only library alongside the examples. Add it to the trial [launcher](../../../../scripts/umbel-components.mjs) via `UMBEL_COMPONENTS_LIBRARIES`. Use [Umbel](../../../../endpoints/umbel/plugins/components/README.md) to verify `components-pattern-list` and `components-pattern-open` find it and `components-brief` still gives the same button-only guidance. For future elements reserve a distinct tag prefix per kit library and include a manifest and guide. Test unambiguous lookup after deploying the packs together. No new marketplace, loader or commands are proposed.
- **Appearance.** Start with the existing [target size and theme defaults](../../../../foundations/fast-af/packages/violet-elements/src/theme/violet-token-defaults.ts). Scope spacing and typography to the panel. Avoid overriding automatic touch sizing with a fixed compact target. Preserve visible focus, meaningful labels and room for text zoom. Never style private shadow internals or force compact sizing on the surrounding page.

## Pilot — one adjustable property

Build two small Specimen examples using the existing [slider](../../../../foundations/fast-af/packages/violet-elements/src/slider/violet-slider.guide.json) and [text field](../../../../foundations/fast-af/packages/violet-elements/src/text-field/violet-text-field.guide.json). Use opacity from 0 to 100 in steps of 1 and gain from −24 to +6 in steps of 0.5. Each app supplies the range, step, labels, units, authoritative value and local preview. Include units in both labels and the slider’s `value-text`. Keep the numeric field editable without a suffix.

1. **Start with a pattern.** Lay out a label, slider and exact field. Retain two clearly named keyboard targets. Stack the field if the row cannot fit. Let the controls handle focus and their own arrow keys. Record the CSS and event handling that each example still needs.
2. **Extract only repeated behavior.** If both examples require custom synchronization, compare a local controller with the app-specific implementations. It coordinates a temporary value and an edit request. The app translates a request into its existing command, owns undo and supplies the accepted value. Only one path writes to the app. No command on every pointer movement.
3. **Compare before adopting.** Walk the same tasks for each version tried. Recommend the smallest version that passes the checks below. A working pattern with no runtime addition is a successful outcome.

| Gesture or outcome | Observable result |
| --- | --- |
| Drag, then release | Preview locally on `input`. On `change` request one edit if the normalized value changed. |
| Interrupt a drag | On `pointercancel` the [slider](../../../../foundations/fast-af/packages/violet-elements/src/slider/violet-slider.ts) commits the last preview without reading the cancellation coordinates. Require that exact value and one edit if changed. |
| Press or hold an arrow on the slider | One changed step is one edit, including key repeats. Violet emits both events for each step. Record whether repeated undo becomes a problem. |
| Step the exact field with an arrow | Use `type="number"` with the same minimum, maximum and step. Each changed step requests one edit and adds one undo entry on acceptance. A subsequent blur adds none. |
| Type a valid value, press Enter, then leave the field | Commit once. Reflect the accepted value in both controls without echoing a change. |
| Type a valid value and click elsewhere | Commit on blur, including when moving to the slider. A subsequent drag is a separate edit. |
| Type an empty, invalid, off-step or out-of-range value | Explain the error and preserve the draft on blur. Send no edit. The next deliberate slider adjustment replaces the draft and clears the error. |
| Press Escape while editing text | Restore the last accepted value and clear any preview or error. Blur sends nothing. |
| The app rejects the edit | Restore the accepted value, announce the failure and keep focus reachable. |
| Undo from the app after an accepted change | Restore both controls and the preview without issuing another edit. |

Both controls expose value state. For a trial binding using [Controls](../../active/controls/STATUS.md), expose one writable property for the pair. Check that one fill updates both displays through a single edit and one restore returns them to the previous value. Do not bind a second writer to the preview.

The first trial uses local synchronous acceptance and one selection. Defer remote conflicts, multi-selection, custom scales, an undo engine, drag cancellation beyond what the control exposes, and form submission. No recorder, timeline, chart engine or docking system is part of the pilot.

## Test and evaluate in Specimen

Use a separate Specimen bench for the examples and the trial pattern library. Import the public Violet controls. Keep the fixtures out of Violet's own story set because its stories contribute to the [shipped pack](../../../../foundations/fast-af/packages/violet-elements/scripts/export-pack.mjs). Show an opacity swatch and a gain readout, a reset action and a log of previews, every edit request, its outcome and undo entries. Use a local model so the examples run without an editor, audio device or service.

Follow [Specimen's installation steps](../../../../foundations/specimen/README.md#install) for the CLI, Chromium and native host. Build the bench's UI dependencies. Run the [CLI](../../../../endpoints/specimen-cli/README.md) from the trial directory or pass `--root` with its path. The repository's `pnpm test:stories` checks Violet separately.

1. **Exercise the behavior.** Add story `play` checks for the interaction table. Use `specimen list`, `specimen run <id>` and `specimen a11y <id>` for each fixture. Assert values and focus, and count requests independently of accepted edits and undo entries. For example, Enter followed by blur must send exactly one request even if the app ignores duplicates.
2. **Review the experience.** Open the URL from `specimen serve`. Try the same edits at normal and narrow widths, next to an ordinary form. Compare the pattern and controller versions if both exist. Check real pointer interruption, held keys and assistive technology manually as well.
3. **Record the decision.** For each example record the story identifier, version tried, expected and observed counts, accessibility results, remaining app code and any failed steps. Share the evidence with a recommendation to keep the pattern, investigate a controller or stop. The stories test interaction and layout. Only an application can establish whether its command and undo paths fit.

### Trial criteria

- **Discovery.** Generate the trial library's records with `specimen pack` and require `specimen pack-check` to pass. Run the Umbel discovery checks above with the trial library enabled. Find and open the property editing pattern, compare the button brief to the baseline, and confirm Violet's own records remain unchanged.
- **Pattern trial.** Both examples pass the interaction table. Log preview, edit and undo counts. Each accepted change creates one undo entry. Unchanged values, invalid or discarded text and rejected edits create none.
- **Controller trial, if needed.** Compare the app-specific handlers and style overrides before and after. Keep a controller only if it removes duplicated edit logic from both examples without product flags, private selectors or a second focus model.
- **Inclusion.** Check keyboard-only operation, screen reader names and values, forced colors, 200% zoom, a narrow panel and a coarse pointer. A neighboring ordinary form retains its normal sizing. Record the results alongside the examples.

### Before distributing any code or metadata

- **Installation.** Compare clean consumer installs from packed artifacts, with and without the proposed change. Record tarball sizes, transitive dependencies and installed bytes. Reject any new base dependency. Report any increase from a shared subpath or [pack metadata](../../../../foundations/fast-af/packages/violet-elements/scripts/export-pack.mjs) for explicit approval. A separate kit must add zero bytes to a base install. Repeat with just a legend before claiming renderer independence.
- **Browser cost.** Build the same production fixtures before and after with a pinned toolchain, once with `@lushly-dev/violet-elements/button/define` and once with the current root import, which registers the whole library. Include any supporting token or base changes in the comparison. Compare the dependency graph, emitted JS and CSS bytes, assets and registered tags. Require zero additional kit dependencies, bytes, registrations, listeners or style changes in both. Report the incremental cost of the property editor separately.
- **Independence.** If a package is needed, try a clean consumer install with supported peer versions and confirm one shared runtime. Before admitting a second kit, test each alone and both together in either order, with global and scoped registration where applicable. Check style isolation, focus and catalog resolution. A conflict blocks that combination until resolved.

## Decision after the trial

**Stopping point.** The proposed pilot owner is the Violet Elements maintainer. Limit the trial to the two examples and at most one comparison. Return the results to the AFD owner for a decision. If the pattern suffices, recommend it and stop. If a trial fails an interaction or accessibility check, record the gap before expanding scope.

**Adoption decision.** The examples are fixtures. Before supporting a runtime kit, verify the interaction in two independently maintained applications against their actual command and undo paths. Record what each app removed, what it still owns, who maintains the kit and its measured cost. If only one benefits, leave the behavior there and share the pattern.

Later candidates include a resizable split pane informed by [Loam’s resize handle](../../../../endpoints/loam/packages/chrome/src/elements/resize-handle.ts) and a toolbar with keyboard navigation and overflow. Test each against a non-media workflow. Data Visualization would need its own pilot.
