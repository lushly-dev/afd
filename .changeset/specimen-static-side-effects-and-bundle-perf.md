---
'@lushly-dev/specimen': patch
---

Preserve side-effect-only consumer source imports in `buildStatic` even when `package.json` scopes `"sideEffects"` to `dist/` (#4824), disable Vite's modulepreload polyfill in the static review bundle, and optimize native host suite bundling by aliasing `axe-core` to `axe.min.js` and deduplicating same-major `aria-query` copies.
