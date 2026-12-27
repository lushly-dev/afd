# Take unused code out of Loam's first load

- Date: 2026-12-26
- Area: every other area
- Pull request: on `lush/loam-first-load`

`main` at `dd00b779d` loaded 102,330 gzipped bytes of JavaScript before first paint, which is the whole limit. This branch loads 100,805, so 1,525 bytes are free again. The limit is unchanged, and so is what the page shows and what each command answers.

What was taken out, with what each part saved on its own. A part was measured by cutting it from the built file, or by a build with and without it, and the `main.ts` figure is what the others leave:

- **The preload half of Vite's dynamic import helper, about 590 bytes.** The helper adds a `<link>` for each file an import needs and the page does not have. Loam builds with `modulePreload: false` and links its one stylesheet in `index.html`, so it never added one. `scripts/narrow-preload.mjs` takes that half out and keeps the import and the `vite:preloadError` event. The build fails if what it takes out is not the text that was read here, if `modulePreload` is on, or if an import comes to need a stylesheet `index.html` does not link.
- **The names of `fast-element`'s error codes, about 480 bytes.** The library keeps a two-way table of 27 codes and names, and only its `debug.js`, which the page never loads, turns a code into words. `scripts/narrow-fast-messages.mjs` makes each code a constant of the library's own `interfaces.js`. A virtual module in its place stopped `build:notices`, and so the installers: the desktop's notices know the licence of a real file, not of a module the build made up. A test now puts such a build's record through the notices reader. The build also fails if anything else in that file comes to read the table. An error says the same code as before. The published library is unchanged.
- **The longer form of a lazy import, about 190 bytes.** Vite wraps a destructured import in a longer preload (#4668). The first load's lazy imports now read the export off the module, as `url-sync.ts` does. `copilot.js` and `task-panel.js` stay destructured, because read whole they kept 163 and 126 more bytes nothing uses.
- **`main.ts` and `host.ts` written more than once, about 120 bytes.** The join, recovery and OAuth pages share one path, the provider's address and methods are read once, and options that may be absent are passed as they are.
- **Exports nothing in the page reads, about 160 bytes.** `CHROME_ELEMENTS`, `STATE_PROPERTIES` and `LOCAL_MEMBERSHIP` are marked so the bundler can drop them. The `focusRing` and `visuallyHidden` styles, used nowhere, are deleted.

An error thrown inside one of the changed `then` calls now also raises `vite:preloadError`, as #5371 recorded for `url-sync.ts`. Nothing in Loam listens for that event, and each `catch` still sees the error.

`scope/first-paint.test.ts` had three checks that raced with stage B, which asks for its files a moment after the mark. The empty shell's check waited for `late`, but only after the page that asks for it was closed. The deep link's and the held manifests' read the held requests once, after something that does not wait for stage B. The first page now stays open until it has asked, and the other two wait for the request.

Verified on Node 26.13.1:

- `pnpm -F @lushly-dev/loam-web budget`: 102,330 gzipped bytes before and 100,805 after, 330,669 and 324,478 minified. No lazy chunk grew. Of the other limits, only the `copilot-panel` row went up, by 3 gzipped bytes, which come from the renamed files it imports.
- `pnpm -F @lushly-dev/loam-desktop build:notices` on that build, and `desktop/test/notices.test.ts`.
- The unit tests of `web` (363), and the type checks of `web` and `desktop`. The unit tests of `chrome` (553) and `kernel` (3,187) ran before the last changes, which touch neither.
- On that same build, 187 page tests: `scope/first-paint`, `scope/rail`, `tasks`, `copilot-shell`, `boot`, `shell`, `apps/refusal`, `documents/new`, `identity/oauth`, `identity/account` and `identity/sign-in`. `identity/oauth` now also opens the four provider pages of a deployment with no provider, and reads what each says. The full browser suite, the installers and the hosted tests did not run.

Left for later, both in published packages: the batch and pipeline code of `afd-core` and `afd-server` is about 8 KB gzipped of the first load, and could load with stage B if the packages allowed it.
