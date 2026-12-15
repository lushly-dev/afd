# Bounded savings on `kernelMinified` (#4668)

- Date: 2026-12-14
- Area: phase 7, kernel
- Pull request: [#5260](https://github.com/lushly-dev/afd/pull/5260), on `t3/reduce-kernel-web-budget` (Ref [#4668](https://github.com/lushly-dev/afd/issues/4668), non-closing)

Removed non-first-paint runtime exports from `@lushly-dev/loam-kernel`'s root `index.ts` so the standalone kernel bundle no longer pulls late, hosted-server, or internal-only values into `kernelMinified`, matching existing subpaths (`/palette`, `/mounted`, `/team-server`, `/account-data`):

- Removed `SHELL_COMMAND_NAMES` (late-only command list) from root `index.ts` (zero consumers outside `kernel/src/`).
- Moved `trust-records.ts` runtime values (`SERVER_COMMANDS`, `ROUTED_WRITES`, `TEAM_SERVER_COMMANDS`, `AUTOMATION_SERVER_COMMANDS`, `isServerCommandCall`, `isServerRoutedCall`, `canonicalJson`, etc.) off root `index.ts` onto `@lushly-dev/loam-kernel/trust-records` while keeping all trust-record types exported from root, and updated the three `@lushly-dev/loam-host` consumers (`kernel-call.ts`, `module-services.ts`, `module.test.ts`).
- Removed internal-only `APP_CALLABLE_SHELL_COMMANDS*` re-exports from root `index.ts` (zero consumers outside `kernel/src/`; kept in `types.ts` for kernel-internal imports).
- Moved `TOAST_CAP` from `overlays/store.ts` to `overlays/owner.ts` (re-exported by `overlays/store.ts`) and pointed root `index.ts` at `./overlays/owner.js` so `overlays/store.ts` is no longer pulled into the eager kernel graph.

`pnpm -F @lushly-dev/loam-web budget` measured `kernelMinified` down from 181,062 to 174,574 bytes (`-6,488` bytes, 2.53% under its pre-headroom ceiling of 179,110 and 2,744 bytes below the 99% target of 177,318). Because `measureKernel` builds root `index.ts` as a standalone library entry (retaining every root export), while the web page's first paint already tree-shook these unused exports, the 6,488-byte reduction is on `kernelMinified` alone and page bytes (`jsMinified` / `jsGzip`) stay unchanged. Lowered `CEILINGS.kernelMinified` in `endpoints/loam/packages/web/scripts/budget.mjs` from 182,590 to 178,070 (`174,574 + 2%`, rounded up to 10 bytes). Preserved #5236's `builderMinified` savings (20,713 of 21,130); no other minified row grew, and `fontsBytes` and all post-headroom amended rows remain untouched and parked.
