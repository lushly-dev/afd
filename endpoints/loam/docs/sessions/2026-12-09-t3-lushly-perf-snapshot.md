# Lushly bundle and hosted startup performance optimizations

- Date: 2026-12-09
- Area: every other area
- Pull request: [#4841](https://github.com/lushly-dev/afd/pull/4841), on `t3/lushly-perf-snapshot`
- Related issues: [#4824](https://github.com/lushly-dev/afd/issues/4824) (Specimen static review-page defect found during review)

## Changes

- **Manifest validator compaction (`@lushly-dev/loam-manifest`):** Stripped non-runtime schema annotations while preserving `dependentRequired`, `properties`, `const`, `enum`, `default`, and `examples`; emitted compact standalone validators with shared error/context helpers, safe pattern reuse, inlined leaf schemas, positional internal sub-validators, and fixed-point alpha-equivalent deduplication outside string literals. Lazy-loaded `tldts` only for non-loopback server domains.
- **Auth & Better Auth narrowing (`@lushly-dev/afd-auth`, `@lushly-dev/loam-web`):** Added `BetterAuthSessionAdapter` in `@lushly-dev/afd-auth`, removed the unused `organizationClient()` plugin from Loam web auth, and added fail-closed build-time narrowing for unused `@better-fetch/fetch` and `better-auth` URL helpers.
- **FAST-AF hydration tree-shaking (`@lushly-dev/fast-element`, `@lushly-dev/loam-web`):** Extracted internal `hydration-stage.ts` so client-only bundles drop hydration markers and range helpers while keeping `HydratableView` compatibility; added client-only fail-closed stubs in `@lushly-dev/loam-web`.
- **Copilot, MCP, and Zod bundle narrowing (`@lushly-dev/loam-copilot`, `@lushly-dev/loam-kernel`, `@lushly-dev/loam-web`):** Stubbed worker DevTools and unused non-chat activities, flattened `model-meta.js` at build time, narrowed unused MCP OAuth/validator paths, split `zod/v4/core` modules by export DAG across chunk boundaries, and switched kernel refusal commands to `zod/mini`.
- **CSS/HTML template minification & private prop shortening (`@lushly-dev/loam-renderer`, `@lushly-dev/loam-web`):** Added build-time tagged CSS/HTML template minifiers and transform-time deterministic FNV-1a shortening for renderer-private `--_...` custom properties (preserving immutable asset hashes).
- **Hosted cold-start & static-file streaming (`@lushly-dev/loam-deployment`, `@lushly-dev/loam-host`):** Replaced per-file `stat`/sequential `mkdir` with `readdir({ withFileTypes: true })`, deduplicated `mkdir`, and 8-way drain-on-error `copyListed`/`makePrivate`; overlapped independent startup setup with `Promise.allSettled` preserving error order and lock drain; deduplicated `analyzeDeployment` across startup (3× → 1×); streamed `GET` static files directly with 16 KiB chunks.

## Results

- Drove 6 Loam bundle rows from 83–100% down to ≤ 75% (`copilotRuntimeOpenaiGzip` 68.79%, `copilotRuntimeAnthropicGzip` 70.58%, `authMinified` 73.04%, `mountMinified` 73.68%, `copilotPanelGzip` 73.94%, `appsMinified` 74.17%) and cut first-paint JS by 51.6 kB minified / 12.9 kB gzip with 0/54 ceilings raised.
- Cut `loam-host` `writeDeployment` 6.9× (646.5 → 93.3 ms) and `makePrivate` 10.2× (129.9 → 12.7 ms) on Windows.

## Follow-ups

- Specimen perf wins (`axe.min.js` alias, slim manifest, single `aria-query`) and [#4824](https://github.com/lushly-dev/afd/issues/4824) are deferred to a separate Specimen PR.
- Evaluate Linux CI hosted-profile RSS after this PR lands before deciding on `--max-semi-space-size=2` or entry-point bundling for `loam-host`.
