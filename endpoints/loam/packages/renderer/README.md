# @lushly-dev/loam-renderer

The renderer frame for Loam's worker apps ([phase 7 specification](../../docs/phases/7-builder/spec.md), sections 3 and 4; D189 to D191, D202, D203). A worker app's view code runs in a dedicated worker with no DOM and no network; it describes its view as tree operations, and this frame applies them, admitting only the allow-list.

## What it holds

| Part | Where | What |
| --- | --- | --- |
| The allow-list | `src/allow.generated.json`, `RENDERER_ALLOW_LIST` | Generated from `@lushly-dev/violet-elements/custom-elements.json` by `scripts/allow-list.mjs` (4.2, D202): the 18 Violet elements and the plain tags, each attribute with a closed value type, the events and the methods. Run `pnpm -F @lushly-dev/loam-renderer generate` after Violet's manifest changes; `test/allow.test.ts` fails while the checked-in file differs |
| The protocol | `src/protocol.ts` | The operations, answers, refusal reasons and limits of 4.1 and 4.5, the ordered batch of D203 and the two messages the frame takes from its parent (3.3) |
| The renderer | `src/renderer.ts` | Applies batches on the tree port: `Map` lookups only, ids scoped with the tree's prefix, values admitted by type, the rate and refusal limits, and chunked resyncs |
| The bootstrap | `src/bootstrap.ts` → `dist/sandbox/renderer/bootstrap.js` | Acts only on its parent's `loam.worker-view` and `loam.host-context`, starts one worker from a `blob:` of the view's code and hands it the tree port and the app port, nothing else (3.5) |
| The kit | `src/kit.ts` → `dist/sandbox/renderer/kit.js` | Defines the 18 Violet elements |
| The module record | `scripts/module-record.mjs` | Writes a build's module record for the desktop's third-party notices: this frame's, the copilot frame's and the shell's |

The root export has no DOM: a kernel command reads `RENDERER_ALLOW_LIST` from `@lushly-dev/loam-renderer`, or the raw file from `@lushly-dev/loam-renderer/allow.generated.json`.

## Build and test

`pnpm -F "@lushly-dev/loam-renderer..." build` builds `dist/` and `dist/sandbox/renderer/` (`index.html`, `bootstrap.js`, `kit.js`, with `sizes.json` for `budget`'s two rows and `modules.json` for the notices). The web build copies the frame to its `dist/sandbox/renderer/`; every host serves it under `rendererFramePolicy` (`@lushly-dev/loam-deployment/frame-policy`) or `renderer_policy` on the desktop.

- `pnpm -F @lushly-dev/loam-renderer test`: the allow-list and the built scripts (P7-A2, P7-A3).
- `pnpm -F @lushly-dev/loam-renderer test:browser --project chromium` (or `firefox`, `webkit`): P7-A2 in a real frame on a second origin. `loam.yml` runs each engine in its job.
- The boundary over HTTPS is `@lushly-dev/loam-web`'s `test/browser/renderer.test.ts`; the desktop's webviews are `@lushly-dev/loam-desktop`'s `test/renderer.test.ts`.
