# Loam AI catalog `specVersion` set to `0.9`

- Date: 2026-12-12
- Area: phase 6, hosts and distribution
- Issue: [#4909](https://github.com/lushly-dev/afd/issues/4909)
- Branch: `t3/loam-ai-catalog-spec-version`

Updated Loam's optional `/.well-known/ai-catalog.json` document from `specVersion: "1.0"` to
`specVersion: "0.9"` to match the published AI Catalog v0.9.0 specification (which reserves `"1.0"`
for the final v1.0 release), aligning with Umbel's phase 7 catalog.

Changes:

- `endpoints/loam/packages/host/src/discovery.ts`: changed `AiCatalogDocument.specVersion` and
  `buildAiCatalog()` to `'0.9'`.
- `endpoints/loam/packages/host/src/discovery.test.ts`,
  `endpoints/loam/packages/host/src/testing/dev-host.test.ts`, and
  `endpoints/loam/packages/web/test/hosted/discovery.test.ts`: updated expected `specVersion` to
  `'0.9'`.
- `endpoints/loam/docs/phases/6-hosts/spec.md` (section 11.5): updated the AI catalog row to `"0.9"`
  and noted that it moves to `"1.0"` when AI Catalog v1.0 is published.

Verified 2026-12-12: `pnpm verify` (Loam build, `@lushly-dev/loam-host` typecheck and unit tests,
`@lushly-dev/loam-web` `typecheck:hosted`, `test:hosted`, `test:production`, and
`test:mounted:hosted`) and `node scripts/check-doc-lines.mjs`.
