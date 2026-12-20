# Professional Workspaces in Specimen

Try editing a layer’s opacity and a track’s gain with the same two controls. The landscape and waveform are drawn locally. The gain example scales sample peaks and plays no audio. Both examples are private fixtures for the [Professional Workspaces proposal](../../../docs/features/proposed/professional-workspaces/professional-workspaces.proposal.md).

## Try it

Use the repository’s [toolchain](../../../SETUP.md) from the root. The native [Specimen host](../../../foundations/specimen/README.md#install) needs Rust.

```sh
pnpm install --frozen-lockfile
pnpm -F "@afd/example-professional-workspaces..." -F "@lushly-dev/specimen-cli..." build
pnpm -F @lushly-dev/specimen build:host
pnpm -F @lushly-dev/specimen exec playwright install chromium
node endpoints/specimen-cli/dist/bin.js --root packages/examples/professional-workspaces serve
```

Open the local URL and select **Opacity** or **Gain**. Drag, then let go. The preview changes during the gesture. Requests and undo depth advance once on release. Type `62` or `-3.5` in the exact field, press Enter, then Tab. Undo should return to the end of the drag.

Open **Test controls and activity**. **Fill** uses the existing AFD control commands to edit the same property. **Restore** returns to the value before that fill. If you edit it yourself first, the old restore is refused. Select **Reject next edit** to see a declined request. **Reset** restores the starting value, counters and history. The log shows the four most recent events.

## Reproduce the checks

From `packages/examples/professional-workspaces`, run `pnpm test` for the model and binding. Run `pnpm run test:bench` for both stories, pack drift, axe, native keyboard behavior and narrow layouts in Chromium. The keyboard checks use a temporary static build so a development reload cannot interrupt an edit.

To repeat the keyboard, recovery, fill and layout checks in all three engines, run the following commands. Specimen plays and axe still run in Chromium.

```sh
pnpm exec playwright install chromium firefox webkit
pnpm run test:bench --all-browsers
```

For individual cases run the [Specimen CLI](../../../endpoints/specimen-cli/README.md) from the example directory.

```sh
node ../../../endpoints/specimen-cli/dist/bin.js validate
node ../../../endpoints/specimen-cli/dist/bin.js list
node ../../../endpoints/specimen-cli/dist/bin.js run professional-workspaces-property-editor--opacity
node ../../../endpoints/specimen-cli/dist/bin.js run professional-workspaces-property-editor--gain
node ../../../endpoints/specimen-cli/dist/bin.js a11y professional-workspaces-property-editor--opacity
node ../../../endpoints/specimen-cli/dist/bin.js a11y professional-workspaces-property-editor--gain
node ../../../endpoints/specimen-cli/dist/bin.js pack-check
```

The [preview pattern](patterns/property-editor/pattern.json) belongs to the `workspaces` library. Regenerate its [records](_generated/pack) with `node ../../../endpoints/specimen-cli/dist/bin.js pack`. To try discovery, add this directory’s absolute path to `UMBEL_COMPONENTS_LIBRARIES` in the [Umbel launcher](../../../scripts/umbel-components.mjs) environment. Ask `components-pattern-list` for `library: "workspaces"`, then `components-pattern-open` for `pattern: "property-editor"` in that library. The trial does not register a tag or change the default catalog.

## What the trial showed

**Keep the pattern and the binding local.** The [binding](src/property-editor.ts) coordinates a draft and a commit. The [example model](src/session.ts) supplies the range, step, labels, formatting, acceptance and undo. Each example registers one numeric control. The [inspector](src/inspector.ts) owns the preview and diagnostics. None of this code ships in Violet.

The plain JavaScript sketch established the two targets and the drag, exact entry and undo task. The native range and number inputs handled basic edits, but the sketch silently ignored invalid steps and had no rejection path. The conversion kept Violet’s labels, focus, arrow keys and touch sizes. A container query stacks the controls. The examples style no shadow internals.

For the comparison, each example first had its own Violet handlers. Both versions passed the same story and keyboard checks. They repeated six listener registrations per implementation across slider preview and commit, draft input, field commit, unchanged blur and Escape. Keeping one local implementation removed that duplication without changing the layout or the number of listeners on a rendered row. Only the shared version remains.

### Observed behavior

Both stories matched the counts below. Counts start from reset for each row. Requests include rejections. A restore is a new accepted edit. Undo replays the previous value locally.

| Task | Previews | Requests | Accepted | Undo depth |
| --- | ---: | ---: | ---: | ---: |
| Two changed pointer positions, then release or interrupt | 2 | 1 | 1 | 1 |
| Same drag followed by Undo | 2 | 1 | 1 | 0 |
| Three slider arrow steps, including repeats | 3 | 3 | 3 | 3 |
| Exact field arrow and blur | 0 | 1 | 1 | 1 |
| Changed text, Enter and Tab, or blur alone | 0 | 1 | 1 | 1 |
| Unchanged, empty, off-step, out-of-range or discarded text | 0 | 0 | 0 | 0 |
| Rejected exact edit | 0 | 1 | 0 | 0 |
| Fill, then Restore | 0 | 2 | 2 | 2 |

- **Opacity** starts at 68% and accepts whole percentages from 0 to 100. **Gain** starts at −6 dB and accepts half-decibel steps from −24 to +6. The sample fills are 62% and −3.5 dB.
- The first touch test exposed competing native range edits and a cancellation jump. With the slider correction, Chromium touch emulation preserved the last of three previews at 72% and −2.5 dB on both release and cancellation. Each made one request. Repeated arrow steps create separate undo entries, which can be tedious for a long adjustment.
- An unchanged blur can omit the native change event. The binding releases the draft on focus loss in that case. Invalid text stays visible until corrected, discarded or replaced by a deliberate slider adjustment. A rejected edit restores both values and announces the failure.
- During a draft, `control-list` reports the property as read-only and explains when to list it again. This protects the edit. Controls has no separate state for temporary unavailability, so a direct `control-set` refusal can suggest the person cannot change the value either. A real integration should distinguish a pending draft from a permanently read-only property.
- Browser-driven keyboard and recovery checks passed in Chromium, Firefox and WebKit. Both Specimen plays passed axe before and after settling. A separate scan of expanded diagnostics flagged the checkbox for manual label review. Chromium exposed a single checkbox named **Reject next edit**. Clicking the label and pressing Space both worked.
- Chromium exposed numeric slider values even with `aria-valuetext` set, so both visible names include units. Invalid fields exposed the range and step as an accessible description. Forced colors preserved focus. Physical touch hardware and a live screen reader remain untested.
- The panel fit at 320 CSS pixels with 200% root text sizing. At 200% Chromium browser zoom, both expanded inspectors fit the resulting 321 CSS pixels without horizontal scrolling. An arrow step and exact entry still made two edits. The exact field and adjacent ordinary form both measured 32 px high with a fine pointer and 44 px with a coarse pointer.
- Umbel listed and opened the pattern. The button-only brief was byte-identical with the trial enabled. The pattern has no component records and adds no Violet tags.

### Cost and next decision

I compared clean consumer installs of the packed FAST Element and Violet Elements packages at `b3a78c6d3` and again with the bench added. Both runs included the slider correction and updated disabled styles. Node 26.13.1, pnpm 12.22.0 and Vite 8.3.5 were held constant. Both tarballs were byte-identical across runs (542,872 and 1,365,476 bytes respectively). The same five packages occupied 12,227,456 bytes of installed files, excluding links and the lockfile. The three transitive packages were `tslib`, `@tanstack/virtual-core` and `@webcomponents/scoped-custom-element-registry`.

| Consumer entry | JS bytes in both builds | Gzip bytes | Modules | Registered tags |
| --- | ---: | ---: | ---: | ---: |
| `@lushly-dev/violet-elements/button/define` | 58,045 | 16,068 | 34 | 1 |
| `@lushly-dev/violet-elements` | 978,892 | 209,542 | 294 | 83 |

The emitted scripts matched byte for byte. Neither fixture emitted a separate stylesheet or asset. In Chromium the same 13 listener registrations and computed button styles were observed after mounting a button. In an earlier comparison, the [touch correction](https://github.com/lushly-dev/afd/pull/5437) added 35 gzip bytes to the root import and none to the button import.

A production Vite build targeting ES2022 measured the slider and text field definition imports at 77,757 bytes of JavaScript (20,639 gzip). Retaining the local binding alongside them measured 78,839 bytes (21,019 gzip). The difference was 1,082 bytes (380 gzip) and no CSS. This measures the binding alone. The inspector, preview, history and AFD command adapters are application code.

Before supporting a kit, try this task in two independently maintained applications with real commands and undo. Record what each removes and who would maintain the shared behavior. These two fixtures use the same model and cannot establish that demand.
