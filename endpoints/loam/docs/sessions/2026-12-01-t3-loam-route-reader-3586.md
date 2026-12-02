# 2026-12-01 — Manifest-declared route-reader hook for `kind: 'app'` attachment payloads (#3586)

- Date: 2026-12-01
- Area: phase 5 follow-up, copilot attachments and manifest profile
- Issue: [#3586](https://github.com/lushly-dev/afd/issues/3586) (Epic [#3396](https://github.com/lushly-dev/afd/issues/3396))
- Branch: `t3/loam-plugin-mount-replay`

## Summary

Added the manifest-declared `ui.route_reader` hook so the kernel can resolve routed `kind: 'app'` attachment payload bodies without an agent tool call while staying app-agnostic (E5):

- **`@lushly-dev/loam-manifest`:** added `ui.route_reader = { command }` to `app-manifest.v4.json` (version 4 key `/ui/route_reader`, refused under versions 1–3 with `MANIFEST_SURFACE_UNAVAILABLE`), added `MANIFEST_ROUTE_READER_INVALID`, and enforced read-only (`effects = ["inspect"]`), no `confirm_prompt`, `expose.palette` enabled, non-view-resource, native/view-only, and required string `route`-only input schema (`minProperties <= 1`) rules in `loam-rules.ts`; regenerated `_generated/` types, facts, admitted keys, and standalone validators.
- **`@lushly-dev/loam-sdk`:** exported `RouteReaderResultV1` (`{ content: unknown }`).
- **`@lushly-dev/loam-kernel`:** updated `readAttachment` (`late/copilot-wiring.ts`) to resolve routed `kind: 'app'` attachments through `ui.route_reader.command` on the `'palette'` interface as the calling person (with defense-in-depth instance-ownership, non-mutation, and no-`confirm_prompt` checks plus guarded `result.data` / `data.content` inspection), shared `readContent` helper with `export_command` to stay within the post-D115 bundle budgets (`late` 199,662 / 199,800; `apps` 477,753 / 523,000; 0 ceiling raises), and threaded per-link timeout `AbortSignal` from `attachments.ts` through `deps.run`.
- **Tests & Docs:** added manifest validation tests in `version-four.test.ts` and `cli/src/check.test.ts`, plus kernel attachment resolution, taint, error/size/throwing-getter/timeout-abort, defense-in-depth, `replayKernel` parity, and continuation re-authorization tests in `copilot/attachments.test.ts`; recorded the `ui.route_reader` contract in `endpoints/loam/docs/phases/5-copilot/spec.md` and closed the Phase 5 follow-up in `endpoints/loam/docs/STATUS.md`.
