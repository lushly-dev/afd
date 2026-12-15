# Bounded savings on `builderMinified` (#4668)

- Date: 2026-12-14
- Area: phase 7, builder
- Pull request: [#5236](https://github.com/lushly-dev/afd/pull/5236), on `t3/loam-builder-minified-savings` (Ref [#4668](https://github.com/lushly-dev/afd/issues/4668), non-closing)

Compacted the `STYLES` and `MAIN_WITH_BUILDER` constructable stylesheet literals in `endpoints/loam/packages/chrome/src/builder/builder.ts` into per-rule concatenated string literals so Rolldown constant-folds them without template formatting whitespace or the embedded CSS comment (preserving every rule and `--violet-*` token identically; verified character-for-character against `minifyCssChunk` on `HEAD` at `fc378f971`).

`pnpm -F @lushly-dev/loam-web budget` measured `builderMinified` down from 21,589 to 20,713 bytes (`-876` bytes, 4.50% under its pre-headroom ceiling of 21,690 and 760 bytes below the 99% target of 21,473). Lowered `CEILINGS.builderMinified` in `endpoints/loam/packages/web/scripts/budget.mjs` from 22,030 to 21,130 (`20,713 + 2%`, rounded up to 10 bytes). No other minified row changed; `fontsBytes` and all six post-headroom amended rows remain untouched and parked.
