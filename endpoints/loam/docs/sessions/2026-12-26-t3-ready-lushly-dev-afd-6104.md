# Steady per-chunk stand-in hashes for Loam `budget` gzip rows

- Date: 2026-12-26
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6104`, for [#6104](https://github.com/lushly-dev/afd/issues/6104)

`endpoints/loam/packages/web/scripts/budget.mjs` gzipped emitted chunks with their live build
hashes intact, so unrelated edits to lazy chunks or stylesheets moved `jsGzip` and
`copilotPanelGzip` by several bytes even when the measured chunk's minified content was unchanged.

- **Per-chunk deterministic stand-ins (`createChunkHashNormalizer` and `stableGzipBytes` in
  `packages/web/scripts/budget.mjs`):** replaces only emitted file hashes from the current Vite
  build output in a single pass, mapping each file to a distinct SHA-256 base64url stand-in of the
  same length and alphabet derived from its hashless name. Multiple chunks sharing a base name
  (such as facade/backing pairs) are sorted by hash-independent module metadata normalized relative
  to `ROOT` and fail closed if two duplicate-named files cannot be ordered unambiguously.
- **Wired into every page gzip row:** `jsGzip`, `files[].gzip`, and `copilotPanelGzip` measure
  through `stableGzipBytes`; minified rows and every ceiling in `CEILINGS` stay unchanged. The
  single-file IIFE rows (`copilotRuntimeAnthropicGzip`, `copilotRuntimeOpenaiGzip`,
  `rendererKitGzip`) emit no hashed chunks.
- **Steady figures on `main` (`1878c9fc`):** `jsGzip` measures 100,773 of 102,330 (raw 100,780;
  400 random-hash trials 100,763–100,787, median 100,776; a single fixed string would drop to
  100,498); `copilotPanelGzip` measures 58,349 of 72,800 (raw 58,345).

Verified on 2026-12-26 on Linux by `packages/web/test/unit/budget.test.ts` (8 cases proved red on
`main`, then green), `packages/web/test/unit/ceiling-raises.test.ts`, `pnpm -F @lushly-dev/loam-web
typecheck`, `pnpm -F @lushly-dev/loam-web budget`, and `pnpm check`.
