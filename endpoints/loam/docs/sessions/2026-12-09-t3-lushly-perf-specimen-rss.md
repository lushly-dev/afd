# Specimen perf, #4824 static build fix, and loam-host RSS reduction

- Date: 2026-12-09
- Area: every other area
- Branch: `t3/lushly-perf-specimen-rss`
- Related issues: Closes [#4824](https://github.com/lushly-dev/afd/issues/4824)

## Changes

- **Specimen static build side effects & shell headroom (`@lushly-dev/specimen`):** Added an `enforce: 'pre'` `sourceSideEffects` plugin in `buildStatic` (`foundations/specimen/src/vite.ts`) so Vite's resolver does not mark consumer source modules as side-effect-free when their `package.json` scopes `"sideEffects"` to `dist/` (#4824), while keeping `node_modules` and Specimen's own runtime tree-shaken. Disabled Vite's modulepreload polyfill (`modulePreload: { polyfill: false }`), trimming `violet-elements`'s static shell from 71,106 B to 70,633 B (+473 B headroom under the 71,500 B ceiling).
- **Specimen native host suite bundling (`foundations/specimen/host/src/bundle.rs`):** Added a `resolve_id` hook on `SpecimenLoad` that resolves bare `axe-core` per importer and swaps `axe.js` to its sibling `axe.min.js` when present (1.48 MB → 652 kB unminified suite payload while preserving any consumer's own `axe-core` version) and scopes `aria-query` deduplication strictly to imports originating inside `@testing-library/jest-dom` when `@testing-library/dom`'s copy is `>= 1.0.0`, shares the same major, and satisfies `jest-dom`'s declared `aria-query` range (keeping `buildStatic`'s advisory contract and consumer `aria-query` untouched).
- **FAST-AF Specimen preview manifest (`@lushly-dev/violet-elements`):** Extended `scripts/normalize-custom-elements.mjs` to emit `specimen/custom-elements-events.json` (12.8 kB vs 1.59 MB `custom-elements.json`) containing only the `{ tagName, events: [{ name }] }` slice that Specimen's story runtime reads, and switched `specimen/preview.ts` to import it.
- **`loam-host` resident memory (`@lushly-dev/loam-manifest`, `@lushly-dev/loam-host`):** Switched `json-schema.ts` and `commands.ts` from `import { z } from 'zod'` to named imports, made `hostDevCommand` load `./dev.js` lazily, and replaced in-place `tsc` output with an atomic staged build (`endpoints/loam/packages/host/scripts/bundle-host.mjs`) that compiles and bundles the local-mode startup closure (including `ajv`/`fast-deep-equal` validator helpers and narrow `@lushly-dev/afd-server/define` helpers) with source maps, enforces that all external chunk imports are declared in `dependencies`, and swaps into `dist/` while keeping lazy dynamic imports (`./provider.js`, `./mcp.js`, `./bootstrap.js`, `./copilot-module.js`, `./discovery.js`, `./doctor.js`, `./health.js`, `./app-check.js`), `@lushly-dev/loam-manifest/server`, and `dist/testing/**` external/intact.

## Results

- `loam-host` Windows `profile.test.ts` dev-child (`dist/dev.js`) resident memory dropped from 93 MB to 80 MB (−13 MB), and both `dist/dev.js` and `dist/cli.js` load zero non-English Zod locales.
- `violet-elements` static review page builds with `shellBytes: 70,633 / 71,500` (98.8%), `waste: []`, and `customElements.get('violet-button')` defined with its shadow root live on `specimen.html?id=components-button--overview&frame=1`.
